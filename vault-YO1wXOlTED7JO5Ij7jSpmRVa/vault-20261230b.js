(() => {
  "use strict";

  const FILENAME = "portfolio.enc.json";
  const AAD = new TextEncoder().encode("jacktrader-btc-portfolio-v1");
  const CACHE_MS = 5_000;
  const STORAGE_KEY = "portfolio-last-encrypted-snapshot-v1";
  let cached = null;
  let lastFetchAt = 0;
  let pending = null;
  let pendingCollect = false;
  let requestEpoch = 0;
  const activeControllers = new Set();
  function reconnect() {
    requestEpoch += 1; pending = null; pendingCollect = false;
    for (const controller of activeControllers) controller.abort();
    activeControllers.clear();
  }
  function assertCurrent(epoch) { if(epoch !== requestEpoch) throw new Error("已重新連線，忽略舊請求"); }
  async function deadline(work, ms, onTimeout=()=>{}) {
    let timer;
    try {return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>{onTimeout();reject(new Error("連線逾時，將自動重試"))},ms)})]);}
    finally {clearTimeout(timer);}
  }

  function saveEnvelope(envelope, publishedAt) {
    const encoded = JSON.stringify({ envelope, publishedAt });
    try { sessionStorage.setItem(STORAGE_KEY, encoded); } catch {}
    try { localStorage.setItem(STORAGE_KEY, encoded); } catch {}
  }

  async function getLocalSnapshot() {
    const key = keyFromLink();
    const candidates = [];
    for (const name of ["sessionStorage", "localStorage"]) {
      // Safari can throw even when reading the storage property itself.
      try { const v = JSON.parse(globalThis[name]?.getItem(STORAGE_KEY) || "null"); if (v?.envelope) candidates.push(v); } catch {}
    }
    let best = null;
    async function consider(saved) {
      try {
        const payload = await decryptEnvelope(saved.envelope, key);
        if (!best || Date.parse(payload.latest.timestamp) > Date.parse(best.latest.timestamp)) best = payload;
      } catch {}
    }
    for (const saved of candidates) await consider(saved);
    // The embedded backup is deliberately last in the streamed document.
    // Neither it nor storage access should hold up the first live read.
    if (!best && document.readyState === "loading" && !document.getElementById("portfolioSeed")) {
      await new Promise(resolve => document.addEventListener("DOMContentLoaded", resolve, {once:true}));
    }
    try {
      const seed = JSON.parse(document.getElementById("portfolioSeed")?.textContent || "null");
      if (seed?.envelope) await consider(seed);
    } catch {}
    if (best) {
      best.delivery = { mode: "cached", publishedAt: best.latest.timestamp };
      if (!cached || (!lastFetchAt && Date.parse(cached.latest.timestamp) < Date.parse(best.latest.timestamp))) {
        cached = best;
        // An embedded/local snapshot is displayable, never proof of a network update.
        lastFetchAt = 0;
      }
    }
    return best;
  }

  async function fetchWithTimeout(url, options, timeoutMs, controller = new AbortController()) {
    if (controller.signal.aborted) throw Error('已取消較慢的讀取');
    activeControllers.add(controller);
    try {
      return await deadline((async()=>{
        const response=await fetch(url,{...options,signal:controller.signal});
        const bytes=await response.arrayBuffer();
        return new Response(bytes,{status:response.status,statusText:response.statusText,headers:response.headers});
      })(),timeoutMs,()=>controller.abort());
    } finally {activeControllers.delete(controller);}
  }

  function fromBase64Url(value) {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("加密資料格式無效");
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
    return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
  }

  function keyFromLink() {
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const encoded = fragment.get("k") || "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) {
      throw new Error("私人連結缺少解密金鑰，請從原始 iMessage 連結開啟");
    }
    const raw = fromBase64Url(encoded);
    if (raw.length !== 32) throw new Error("私人連結的金鑰長度不正確");
    return raw;
  }

  async function decryptEnvelope(envelope, rawKey) {
    if (!envelope || envelope.v !== 1 || envelope.alg !== "A256GCM") {
      throw new Error("加密資料版本不支援");
    }
    const iv = fromBase64Url(envelope.iv || "");
    const data = fromBase64Url(envelope.data || "");
    if (iv.length !== 12 || data.length < 17) throw new Error("加密資料損壞");
    let plaintext;
    try {
      const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["decrypt"]);
      plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, data);
    } catch {
      throw new Error("無法解密：連結金鑰不正確或資料已損壞");
    }
    if (envelope.zip === "gzip") {
      if (typeof DecompressionStream !== "function") throw new Error("請更新瀏覽器以讀取壓縮快照");
      plaintext = await new Response(new Response(plaintext).body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    }
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(plaintext));
    } catch {
      throw new Error("解密後資料格式無效");
    }
    if (!payload || !payload.latest || !Array.isArray(payload.history?.points)) {
      throw new Error("解密後快照不完整");
    }
    return payload;
  }

  const RELAY = 'https://www.jacktrader.xyz/_portfolio-data';
  const RELAY_BACKUP = 'https://portfolio-data.jacktrader.xyz';
  // Same publisher and signed protocol, independent hostname. Only use it
  // when neither ordinary address managed to deliver a response.
  const RELAY_RESCUE='https://jack-portfolio-relay.jack-jiaxin-chen.workers.dev';
  let preferBackupUntil = 0;
  let serverClockOffset = 0;
  const toHex = bytes => [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
  // Sign each attempt independently. A timed-out refresh may already be
  // queued, so the relay coalesces requests rather than replaying a nonce.
  async function relayAttempt(base, path, rawKey, epoch, clock) {
    assertCurrent(epoch);
    const label = new TextEncoder().encode('portfolio-cloud-relay-viewer-v1\x00');
    const input = new Uint8Array(label.length + rawKey.length);
    input.set(label); input.set(rawKey,label.length);
    const seed = new Uint8Array(await crypto.subtle.digest('SHA-256',input));
    const prefix = Uint8Array.from('302e020100300506032b657004220420'.match(/../g), x=>parseInt(x,16));
    const pkcs8 = new Uint8Array(prefix.length+seed.length); pkcs8.set(prefix);pkcs8.set(seed,prefix.length);
    let signer;
    try { signer=await crypto.subtle.importKey('pkcs8',pkcs8,'Ed25519',false,['sign']); }
    catch (e) {
      if(e.name==='NotSupportedError')throw Error('瀏覽器不支援安全簽名，請更新系統或改用新版 Safari');
      throw e;
    }
    const ts=Math.floor((Date.now()+clock.offset)/1000), nonce=toHex(crypto.getRandomValues(new Uint8Array(16))), data='{}';
    const digest=toHex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data)));
    const sig=new Uint8Array(await crypto.subtle.sign('Ed25519',signer,new TextEncoder().encode(`${path}:${ts}:${nonce}:${digest}`)));
    const signature=btoa(String.fromCharCode(...sig)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    const options={method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({ts,nonce,data,signature})};
    assertCurrent(epoch);
    let response;
    clock.started?.();
    try {
      response = await fetchWithTimeout(base+path, {...options, redirect:"error"},
        base===RELAY_RESCUE ? 8_000 : path==='/snapshot' ? 22_000 : 8_000, clock.controller);
    } catch (error) {
      if (!clock.controller?.signal.aborted || error.message?.includes('逾時')) clock.networkFailure=true;
      throw error;
    } finally { clock.received?.(); }
    if (clock.controller?.signal.aborted) throw Error('已取消較慢的讀取');
    assertCurrent(epoch);
    const serverDate=Date.parse(response.headers.get('Date')||'');
    // A replayed 200 may carry an old Date. Only an authentication challenge
    // can prompt re-signing, and the adjusted time must work before we keep it.
    if (response.status===403 && !clock.retried && Number.isFinite(serverDate)
        && Math.abs(serverDate-Date.now()-clock.offset)>30000) {
      clock.offset=serverDate-Date.now();
      clock.retried=true;
      return relayAttempt(base,path,rawKey,epoch,clock);
    }
    if(!response.ok) throw new Error(response.status===503?'採集端離線或暫時無法更新；保留原資料截止':`雲端更新未完成（${response.status}）`);
    let packet;
    try { packet = await response.json(); } catch { throw new Error('更新服務回傳格式異常'); }
    if (path==='/refresh') {
      if (typeof packet?.job!=='string' || !packet.job) throw new Error('未收到採集確認');
    } else {
      // An HTTP 200, a login page, or even a broken envelope is not a snapshot.
      const result=await decryptEnvelope(packet?.envelope,rawKey);
      const cutoff=Date.parse(result.latest.timestamp);
      if (!Number.isFinite(cutoff) || cutoff>Date.now()+clock.offset+60_000 || (packet.asof != null && Date.parse(packet.asof)!==cutoff)
          || !Array.isArray(result.latest.accounts) || result.latest.accounts.length!==5)
        throw new Error('五戶快照不完整');
      if (cached && Date.parse(cached.latest.timestamp)>cutoff)
        throw new Error('雲端快照尚未追上已讀資料；保留較新快照');
      packet.payload=result;
    }
    return packet;
  }

  function packetAge(packet) {
    return Date.now()+serverClockOffset-Date.parse(packet.payload.latest.timestamp);
  }

  function stalePacket(packet) {
    const latest=packet.payload.latest;
    return latest.quality!=='complete' || !!latest.collector?.last_error ||
      packetAge(packet)>=90_000 || packet.agent_age_ms>=90_000 ||
      (Number.isFinite(packet.agent_at) && Date.now()+serverClockOffset-packet.agent_at>=90_000);
  }

  function newerPacket(a,b) {
    if(!a)return b;
    const diff=Date.parse(b.payload.latest.timestamp)-Date.parse(a.payload.latest.timestamp);
    if(diff!==0)return diff>0?b:a;
    if(stalePacket(a)!==stalePacket(b))return stalePacket(a)?b:a;
    return (b.agent_at||0)>=(a.agent_at||0)?b:a;
  }

  async function relayRequest(path,rawKey,epoch,firstRoute=null) {
    const first=firstRoute || (Date.now()<preferBackupUntil?RELAY_BACKUP:RELAY);
    const alternate=first===RELAY?RELAY_BACKUP:RELAY;
    const active=new Map();
    let failure, best, timer, startBackup, secondStarted=false, networkFailures=0;
    const slow=new Promise(resolve=>{startBackup=()=>resolve({slow:true})});
    function begin(base,prior) {
      const clock={offset:prior?.offset??serverClockOffset,retried:prior?.retried??false,controller:new AbortController()};
      // Only signed reads may overlap. A refresh command still fails over serially.
      if(path==='/snapshot' && base===first){
        clock.started=()=>{if(!secondStarted)timer=setTimeout(startBackup,2800)};
        clock.received=()=>clearTimeout(timer);
      }
      const work=relayAttempt(base,path,rawKey,epoch,clock)
        .then(packet=>({base,packet,clock}),error=>({base,error,clock}));
      active.set(base,{clock,work});
    }
    begin(first);
    try {
      while(active.size) {
        const waiting=Array.from(active.values(),v=>v.work);
        if(!secondStarted && path==='/snapshot')waiting.push(slow);
        const result=await Promise.race(waiting);
        assertCurrent(epoch);
        if(!result.slow) {
          const {base,packet,error,clock}=result;
          active.delete(base);
          if(error){
            failure??=error;
            if(clock.networkFailure)networkFailures++;
          }
          else {
            serverClockOffset=clock.offset;
            best=path==='/snapshot'?newerPacket(best,packet):packet;
            if(path!=='/snapshot'||(!stalePacket(packet)&&packetAge(packet)<60_000)){
              if(!firstRoute || base!==first) {
                if(base===RELAY)preferBackupUntil=0;
                else if(preferBackupUntil<=Date.now())preferBackupUntil=Date.now()+60_000;
              }
              return best;
            }
          }
        }
        if(!secondStarted){
          secondStarted=true;
          begin(alternate,result.clock);
        }
      }
    } finally {
      clearTimeout(timer);
      for(const {clock} of active.values())clock.controller.abort();
    }
    preferBackupUntil=0;
    if(best)return best;
    if(networkFailures===2 && window.navigator?.onLine!==false) {
      assertCurrent(epoch);
      const clock={offset:serverClockOffset,retried:false};
      const packet=await relayAttempt(RELAY_RESCUE,path,rawKey,epoch,clock);
      assertCurrent(epoch);
      serverClockOffset=clock.offset;
      return packet;
    }
    throw failure;
  }

  function publishPacket(packet,completed,error) {
    const {latest,history}=packet.payload;
    const stale=stalePacket(packet);
    if(packet.agent_age_ms>=90_000)error='採集端離線，顯示最後一筆資料';
    else if(stale&&!error)error='暫無新的完整資料，正自動重試';
    const delivery={mode:'direct',collected:completed&&!stale,publishedAt:latest.timestamp,
      checkedAt:new Date(Date.now()+serverClockOffset).toISOString(),clockOffsetMs:serverClockOffset,
      directError:error||null,transport:'cloud-relay',agentAgeMs:packet.agent_age_ms};
    const result={latest:{...latest,quality:stale?'stale':latest.quality,direct_url:RELAY},history,delivery};
    saveEnvelope(packet.envelope,latest.timestamp);
    cached=result;lastFetchAt=Date.now();
    return result;
  }

  async function fetchRelay(rawKey,collect,epoch=requestEpoch,onProgress,onStage) {
    const baseline=Date.parse(cached?.latest?.timestamp);
    let packet, completed=false, error='';
    if (collect) {
      const manualStart=Date.now();
      try {
        const command=relayRequest('/refresh',rawKey,epoch);
        // An old phone tab can catch up even if the manual command is slow.
        // Keep the command and its receipt separate from the first visible read.
        let early;
        if(Number.isFinite(baseline) && Date.now()+serverClockOffset-baseline>=60_000) {
          early=relayRequest('/snapshot',rawKey,epoch).then(reply=>{
            assertCurrent(epoch);
            if(!stalePacket(reply) && Date.parse(reply.asof||reply.payload.latest.timestamp)>baseline) {
              const interim=publishPacket(reply,false,'');
              onProgress?.(interim);
            }
            return reply;
          }).catch(()=>null);
        }
        let request;
        try {request=await command;}
        catch (e) {
          if(early)packet=await early;
          throw e;
        }
        onStage?.('accepted');
        const started=Date.now();
        const first=started<preferBackupUntil?RELAY_BACKUP:RELAY;
        let other=true;
        while (Date.now()-started<90_000) {
          assertCurrent(epoch);
          try {
            let route=null;
            if(Date.now()-started>=12_000) {
              route=other?(first===RELAY?RELAY_BACKUP:RELAY):first;
              other=!other;
            }
            const firstRead=early;
            early=null;
            const reply=firstRead ? await firstRead : await relayRequest('/snapshot',rawKey,epoch,route);
            if(!reply)throw Error('快照下載失敗，正嘗試重新連線');
            assertCurrent(epoch);
            packet=newerPacket(packet,reply);
            error='';
            const next=packet.payload.latest;
            const advanced=!Number.isFinite(baseline)||Date.parse(next.timestamp)>baseline;
            if (reply.completed_job===request.job) {
              completed=advanced && (!Number.isFinite(baseline)||Date.parse(reply.payload.latest.timestamp)>baseline)
                && !stalePacket(reply) && !stalePacket(packet);
              if (!completed) error=next.relay_error||next.collector?.last_error||'本輪未取得更新的完整快照';
              break;
            }
            // An automatic upload may arrive while waiting for the manual receipt.
            // Render it immediately, without presenting it as a manual success.
            if (advanced && !stalePacket(packet) && (!cached || Date.parse(next.timestamp)>Date.parse(cached.latest.timestamp))) {
              const interim=publishPacket(packet,false,'');
              onProgress?.(interim);
            }
          } catch (e) {
            assertCurrent(epoch);
            error=e.message;
            if(Date.now()-started>=24_000 && (!packet || stalePacket(packet))) {
              if(packet)break;
              throw e;
            }
          }
          await new Promise(resolve=>setTimeout(resolve,2500));
        }
        if(!completed&&!error)error='手動採集未確認，顯示最近取得的資料';
      } catch(e) {
        assertCurrent(epoch);
        error=e.message;
        if (!packet && Date.now()-manualStart>=24_000) throw e;
      }
    }
    packet ||= await relayRequest('/snapshot',rawKey,epoch);
    assertCurrent(epoch);
    return publishPacket(packet,completed,error);
  }

  async function fetchDirect(baseUrl, rawKey, collect = true) {
    if(baseUrl===RELAY)return fetchRelay(rawKey,collect);
    if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(baseUrl)) throw new Error("即時通道網址無效");
    const action = collect ? "refresh" : "snapshot";
    const ts = Math.floor(Date.now() / 1000);
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const hmacKey = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signed = await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(`${action}:${ts}:${nonce}`));
    const signature = [...new Uint8Array(signed)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    let response;
    try {
      response = await fetchWithTimeout(`${baseUrl}/${action}`, {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ts, nonce, signature }),
      }, collect ? 70_000 : 15_000);
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("即時採集逾時；資料截止未更新");
      throw new Error("即時通道連接失敗（網路或 DNS）；資料截止未更新");
    }
    if (!response.ok) throw new Error(`即時採集未完成（${response.status}）`);
    const body = await response.json();
    const result = await decryptEnvelope(body.envelope, rawKey);
    result.latest.direct_url = baseUrl;
    result.delivery = { mode: "direct", collected: collect && result.latest.quality === "complete", publishedAt: result.latest.timestamp };
    saveEnvelope(body.envelope, result.latest.timestamp);
    cached = result;
    lastFetchAt = Date.now();
    return result;
  }

  async function fetchPayload(forceRefresh = false, forceCollect = false, onProgress, onStage) {
    if (pending) {
      if (!forceCollect || pendingCollect) return pending;
      // A background history read must never consume a manual refresh.
      reconnect();
    }
    if (!forceRefresh && cached && Date.now() - lastFetchAt < CACHE_MS) return cached;
    const epoch=++requestEpoch;
    const work = (async () => {
      const key = keyFromLink();
      const retained = cached;
      let directError = "";
      // Stable cloud transport first: no tunnel discovery or Gist dependency.
      try { return await fetchRelay(key,forceCollect,epoch,onProgress,onStage); }
      catch(error) { assertCurrent(epoch); directError=error?.message||'雲端連線暫時不可用'; }
      // Legacy Gist/tunnel discovery is opt-in for migration tests only.
      // A failed current connection must never silently select an old pointer.
      if(window.PORTFOLIO_LEGACY_FALLBACK!==true) {
        const kept=cached||retained;
        if(/^(Load failed|Failed to fetch|NetworkError|fetch failed|Network request failed)/i.test(directError)) {
          directError='暫時連不上更新服務，將自動重試';
        }
        if(!kept)throw new Error(directError);
        const result={...kept,delivery:{mode:'cached',collected:false,directError,publishedAt:kept.latest.timestamp,clockOffsetMs:serverClockOffset}};
        assertCurrent(epoch);cached=result;lastFetchAt=Date.now();return result;
      }
      const gistId = window.PORTFOLIO_CIPHERTEXT_GIST_ID;
      if (!/^[0-9a-f]{20,64}$/i.test(gistId || "")) throw new Error("資料入口尚未完成設定");
      let registry = null;
      let registryRead = false;
      const attempted = new Set();
      let bootstrap = null;
      try {
        const seed = JSON.parse(document.getElementById("portfolioSeed")?.textContent || "null");
        if (seed?.envelope) bootstrap = await decryptEnvelope(seed.envelope, key);
      } catch {}
      async function readRegistry() {
        if (registryRead) return registry;
        registryRead = true;
        try {
          const bucket = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
          const response = await fetchWithTimeout(`https://api.github.com/gists/${gistId}?v=${bucket}`, {
            cache: "no-store", headers: { Accept: "application/vnd.github+json" },
          }, 7_000);
          if (!response.ok) throw new Error("密文入口暫時不可用");
          const gist = await response.json();
          const file = gist?.files?.[FILENAME];
          if (!file || file.truncated || typeof file.content !== "string") throw new Error("密文入口格式錯誤");
          const envelope = JSON.parse(file.content);
          registry = { payload: await decryptEnvelope(envelope, key), envelope, mode: "live", publishedAt: gist.updated_at || null };
        } catch {
          try {
            const response = await fetchWithTimeout(`https://gist.githubusercontent.com/jack0752168/${gistId}/raw/${FILENAME}?v=${Date.now()}`, { cache: "no-store" }, 3_000);
            if (!response.ok) throw new Error("備用密文暫時不可用");
            const envelope = await response.json();
            registry = { payload: await decryptEnvelope(envelope, key), envelope, mode: "raw", publishedAt: null };
          } catch {}
        }
        return registry;
      }
      async function tryDirect(candidates) {
        const ordered = candidates.filter(Boolean).sort((a, b) => Date.parse(b.latest?.timestamp || 0) - Date.parse(a.latest?.timestamp || 0));
        for (const candidate of ordered) {
          const url = candidate.latest?.direct_url;
          if (!url || attempted.has(url)) continue;
          attempted.add(url);
          try { return await fetchDirect(url, key, forceCollect); }
          catch (error) { directError = error?.message || "即時通道不可用"; }
        }
        return null;
      }
      // On every fresh page session, discover the current encrypted routing
      // pointer first. Old HTML seeds can reference a tunnel that died days ago.
      if (lastFetchAt === 0) await readRegistry();
      let direct = await tryDirect([registry?.payload, retained, bootstrap]);
      if (direct) return direct;
      await readRegistry();
      direct = await tryDirect([registry?.payload]);
      if (direct) return direct;
      // A fallback is displayable, never a successful on-demand collection.
      // Never replace newer retained equity/history with an older Gist backup.
      let result = registry?.payload || retained || bootstrap;
      let keepRetained = false;
      if (retained && (!result || Date.parse(retained.latest.timestamp) > Date.parse(result.latest.timestamp))) {
        result = retained;
        keepRetained = true;
      }
      if (!result) throw new Error(directError || "暫時無法讀取資料，請稍後重試");
      result.delivery = {
        mode: keepRetained || !registry ? "cached" : registry.mode,
        publishedAt: keepRetained || !registry ? result.latest.timestamp : registry.publishedAt,
        directError: directError || "即時通道尚未就緒",
        collected: false,
      };
      if (registry && !keepRetained) saveEnvelope(registry.envelope, registry.publishedAt);
      assertCurrent(epoch);
      cached = result;
      lastFetchAt = Date.now();
      return result;
    })();
    const flight=deadline(work,forceCollect?110000:35000);
    pending=flight; pendingCollect=forceCollect;
    try {return await flight;}
    catch(error){if(epoch===requestEpoch)reconnect();throw error;}
    finally {if(pending===flight){pending=null;pendingCollect=false;}}
  }

  function historyForRange(points, range) {
    const seconds = { "1h": 3600, "24h": 86400, "7d": 604800, "30d": 2592000, "90d": 7776000 }[range];
    if (range === "all") return points;
    if (!seconds) throw new Error("曲線時間區間無效");
    const cutoff = Date.now() - seconds * 1000;
    return points.filter((point) => Date.parse(point.timestamp) >= cutoff);
  }

  async function getJson(path, options) {
    if (options?.method && options.method.toUpperCase() !== "GET") {
      throw new Error("此私人連結為唯讀；請在 Mac 本機頁修改現貨數量");
    }
    const request = new URL(path, window.location.origin);
    const payload = await fetchPayload(Boolean(options?.forceRefresh), Boolean(options?.forceCollect),options?.onProgress,options?.onStage);
    if (request.pathname === "/api/latest") {
      const latest = { ...payload.latest, remote: {}, delivery: payload.delivery || {} };
      if ((payload.delivery?.mode && payload.delivery.mode !== "direct") || (latest.quality === "complete" && Date.now() + (payload.delivery?.clockOffsetMs || 0) - Date.parse(latest.timestamp) > 90_000)) {
        latest.quality = "stale";
      }
      return latest;
    }
    if (request.pathname === "/api/history") {
      return { points: historyForRange(payload.history.points, request.searchParams.get("range") || "7d") };
    }
    throw new Error("未支援的資料路徑");
  }

  window.portfolioVault = { getJson, decryptEnvelope, keyFromLink, getLocalSnapshot, reconnect };
})();
