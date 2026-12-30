(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const marketLink = document.getElementById('btcMarketLink');
  if (marketLink) marketLink.href = './market.html' + location.hash;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const PALETTE = ["#78d9f0", "#d2b47e", "#b8a1f1", "#f0a98f", "#9cd5a5"];
  const TOTAL_COLOR = "#70e7bf";
  const state = {
    latest: null,
    points: [],
    dayPoints: [],
    benchmarkPoints: [],
    range: "24h",
    currency: "usd",
    series: "total",
    chartPoints: [],
    accountColors: new Map(),
    busy: false,
    refreshStartedAt: 0,
    refreshSerial: 0,
    collecting: false,
    manualStage: "",
    lastIssue: "",
  };

  const usdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  const signedUsdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0, signDisplay: "always" });
  const usdCentsFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const signedUsdCentsFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "always" });
  const btcFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  const deltaFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4, signDisplay: "always" });
  const deltaPreciseFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 8, maximumFractionDigits: 8, signDisplay: "always" });
  const quantityFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 8 });
  const dateFormat = new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Singapore", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const timeFormat = new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Singapore", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

  function finite(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function timestamp(value) {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value === "number" || /^\d+$/.test(String(value))) {
      const n = Number(value);
      return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : null;
    }
    const n = Date.parse(value);
    return Number.isFinite(n) ? n : null;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  }

  function formatUsd(value) {
    const n = finite(value);
    return n === null ? "—" : usdFormat.format(n);
  }

  function formatUsdCents(value) {
    const n = finite(value);
    return n === null ? "—" : usdCentsFormat.format(n);
  }

  function formatBtc(value) {
    const n = finite(value);
    return n === null ? "—" : `${btcFormat.format(n)} BTC`;
  }

  function formatTheta(value) {
    const n = finite(value);
    return n === null ? "—" : `${signedUsdCentsFormat.format(n)}／天`;
  }

  function formatPositionTheta(item) {
    const kind = item.kind || (finite(item.market_value_usd) !== null ? "option" : "future");
    return kind === "option" ? formatTheta(item.theta_usd) : "—";
  }

  function formatDelta(value) {
    const n = finite(value);
    return n === null ? "—" : `${deltaFormat.format(n)} BTC`;
  }

  function formatDeltaPrecise(value) {
    const n = finite(value);
    return n === null ? "—" : `${deltaPreciseFormat.format(n)} BTC`;
  }

  function formatQuantity(value) {
    const n = finite(value);
    return n === null ? "—" : quantityFormat.format(n);
  }

  function futuresNotional(rows) {
    return (Array.isArray(rows) ? rows : []).reduce((sum, row) => {
      const notional = finite(row.notional_usd);
      const kind = row.kind || (finite(row.market_value_usd) !== null ? "option" : "future");
      return notional !== null && kind === "future" ? sum + Math.abs(notional) : sum;
    }, 0);
  }

  const CASH_ASSETS = new Set(["USD", "USDT", "USDC", "USDG", "U", "FDUSD", "TUSD", "BUSD", "DAI", "USDE", "USDS", "PYUSD", "EUR", "GBP", "HKD", "CNY", "SGD"]);

  function grossUsdExposure(data) {
    let spot = 0;
    let futures = 0;
    let options = 0;
    let unvalued = 0;
    for (const account of (Array.isArray(data.accounts) ? data.accounts : [])) {
      for (const row of (Array.isArray(account.holdings) ? account.holdings : [])) {
        const asset = String(row.asset || "").toUpperCase();
        if (!asset || asset === "淨值調整" || CASH_ASSETS.has(asset) || finite(row.quantity) === 0) continue;
        const value = finite(row.usd);
        if (value === null) unvalued += 1;
        else spot += Math.abs(value);
      }
    }
    for (const row of (Array.isArray(data.derivatives) ? data.derivatives : [])) {
      const value = finite(row.notional_usd);
      if (value === null) { unvalued += 1; continue; }
      const kind = row.kind || (finite(row.market_value_usd) !== null ? "option" : "future");
      if (kind === "option") options += Math.abs(value);
      else futures += Math.abs(value);
    }
    return { spot, futures, options, unvalued, total: spot + futures + options };
  }

  function directionalUsdExposure(data) {
    const btcPrice = finite(data.btc_usd);
    const btcDelta = finite(data.total_delta_btc);
    if (btcPrice === null || btcDelta === null) return null;
    const byAsset = new Map();
    let unvalued = 0;
    for (const account of (Array.isArray(data.accounts) ? data.accounts : [])) {
      for (const row of (Array.isArray(account.holdings) ? account.holdings : [])) {
        const asset = String(row.asset || "").toUpperCase();
        if (!asset || asset === "BTC" || asset === "淨值調整" || CASH_ASSETS.has(asset) || finite(row.quantity) === 0) continue;
        const usd = finite(row.usd);
        if (usd === null) unvalued += 1;
        else byAsset.set(asset, (byAsset.get(asset) || 0) + usd);
      }
    }
    for (const row of (Array.isArray(data.derivatives) ? data.derivatives : [])) {
      const instrument = String(row.instrument || "").toUpperCase();
      const asset = instrument.match(/^([A-Z]+?)(?=USDT|USDC|USD|-)/)?.[1];
      if (asset === "BTC") continue;
      if (!asset) { unvalued += 1; continue; }
      const kind = row.kind || (finite(row.market_value_usd) !== null ? "option" : "future");
      const usd = kind === "option" ? finite(row.delta_usd) : finite(row.notional_usd);
      if (usd === null) { unvalued += 1; continue; }
      const signed = kind === "option" ? usd : (/short|sell|空|賣/i.test(String(row.side || "")) ? -Math.abs(usd) : Math.abs(usd));
      byAsset.set(asset, (byAsset.get(asset) || 0) + signed);
    }
    const btcUsd = Math.abs(btcDelta * btcPrice);
    const otherUsd = [...byAsset.values()].reduce((sum, usd) => sum + Math.abs(usd), 0);
    const longBtcUsd = Math.max(0, btcDelta * btcPrice);
    const longOtherUsd = [...byAsset.values()].reduce((sum, usd) => sum + Math.max(0, usd), 0);
    return { btcUsd, otherUsd, total: btcUsd + otherUsd, longBtcUsd, longOtherUsd,
      longTotal: longBtcUsd + longOtherUsd, byAsset, unvalued };
  }

  function formatDate(value, onlyTime = false) {
    const ms = timestamp(value);
    if (ms === null) return "時間未提供";
    return (onlyTime ? timeFormat : dateFormat).format(new Date(ms));
  }

  function relativeTime(value) {
    const ms = timestamp(value);
    if (ms === null) return "時間未提供";
    const age = Math.max(0, Date.now() - ms);
    if (age < 60_000) return "剛剛";
    if (age < 3_600_000) return `${Math.floor(age / 60_000)} 分鐘前`;
    if (age < 86_400_000) return `${Math.floor(age / 3_600_000)} 小時前`;
    return formatDate(value);
  }

  function setSync(message, isError = false) {
    $("syncStatus").textContent = message;
    $("syncStatus").classList.toggle("is-error", isError);
  }

  function waitMessage() {
    const seconds = Math.max(0,Math.floor((Date.now()-state.refreshStartedAt)/1000));
    const action = state.collecting ? (state.manualStage === "accepted" ? "已受理，正在核對五戶" : "正在提交刷新請求") : "正在接收最新資料";
    return action + " · 已等 " + seconds + " 秒";
  }

  function renderFreshness(errorMessage = "") {
    const banner = $("freshnessBanner");
    const badge = $("freshnessBadge");
    const title = $("freshnessTitle");
    const detail = $("freshnessDetail");
    const data = state.latest;
    document.documentElement.dataset.portfolioCutoff = data?.timestamp || "";
    document.documentElement.dataset.portfolioClockOffset = String(data?.delivery?.clockOffsetMs || 0);
    const cutoff = timestamp(data?.timestamp);
    banner.className = "freshness-banner";
    if (!data || cutoff === null) {
      if (state.busy && !errorMessage) {
        banner.classList.add("is-loading");
        badge.textContent = state.collecting ? "正在採集" : "正在連線";
        title.textContent = "正在取得五戶資料";
        detail.textContent = waitMessage();
        return;
      }
      banner.classList.add("is-error");
      badge.textContent = "無資料";
      title.textContent = "尚未讀到資產快照";
      detail.textContent = errorMessage || state.lastIssue || "請從原始 iMessage 完整連結開啟，再按右上角刷新。";
      return;
    }
    const ageSeconds = Math.max(0, Math.floor((Date.now() + (data.delivery?.clockOffsetMs || 0) - cutoff) / 1000));
    const waiting = state.collecting || (state.busy && $("refreshButton").getAttribute("aria-busy")==="true" && ageSeconds>=60 && Date.now()-state.refreshStartedAt>=3000);
    const issue = errorMessage || data.delivery?.directError || state.lastIssue;
    const ageMinutes = Math.floor(ageSeconds / 60);
    const cached = data.delivery?.mode === "cached";
    const sourceAges = Array.isArray(data.accounts) ? data.accounts.map((account) => {
      const sourceTime = timestamp(account.asof);
      return sourceTime === null ? Infinity : Math.max(0, Math.floor((Date.now() + (data.delivery?.clockOffsetMs || 0) - sourceTime) / 60_000));
    }) : [];
    const oldestSourceMinutes = sourceAges.length === 5 ? Math.max(...sourceAges) : Infinity;
    const collectorError = data.collector?.last_error;
    const fresh = data.quality === "complete" && !cached && ageSeconds < 90 && oldestSourceMinutes < 10 && !errorMessage && !collectorError;
    if (state.collecting) {
      banner.classList.add("is-loading");
      badge.textContent = "正在採集";
    } else if (fresh && ageSeconds < 60) {
      badge.textContent = "資料已更新";
    } else if (fresh) {
      banner.classList.add("is-stale");
      badge.textContent = "等待新資料";
    } else if (ageSeconds >= 180 || errorMessage || collectorError) {
      banner.classList.add("is-error");
      badge.textContent = "更新中斷";
    } else {
      banner.classList.add("is-stale");
      badge.textContent = cached ? "顯示暫存" : oldestSourceMinutes >= 10 ? "來源較舊" : "資料較舊";
    }
    title.textContent = `資料截止：${formatDate(data.timestamp)}（新加坡時間）`;
    const published = timestamp(data.delivery?.publishedAt);
    const publishText = published === null ? "" : ` · ${data.delivery?.mode === "direct" ? (data.quality !== "complete" ? "上次完整資料" : data.delivery?.collected === false ? "即時讀取" : "即時採集") : "密文上傳"} ${formatDate(data.delivery.publishedAt, true)}`;
    const sourceText = oldestSourceMinutes >= 10 && Number.isFinite(oldestSourceMinutes) ? ` · 最舊帳戶 ${oldestSourceMinutes} 分鐘前` : "";
    const checkedText = data.delivery?.checkedAt ? ` · 最後連線 ${formatDate(data.delivery.checkedAt, true)}` : "";
    detail.textContent = `${waiting ? waitMessage() + " · " : ""}${ageSeconds < 60 ? `${ageSeconds} 秒前` : `${ageMinutes} 分鐘前`}${publishText}${checkedText}${sourceText}${cached ? " · 正使用上次可解密快照" : ""} · 自動讀取每 15 秒${collectorError ? ` · ${collectorError}` : issue && !waiting ? ` · ${issue}` : ""}`;
  }

  async function getJson(path, options) {
    return window.portfolioVault.getJson(path, options);
  }

  async function refresh(forceRefresh = false, forceCollect = false) {
    if (state.busy) {
      const elapsed = Date.now()-state.refreshStartedAt;
      const timedOut = elapsed > (state.collecting ? 115000 : 37000) || elapsed < 0;
      // A tap preempts a passive read. Multiple taps join the same manual job.
      if (!timedOut && (!forceCollect || state.collecting)) return;
      window.portfolioVault.reconnect?.();
    }
    state.busy = true;
    state.collecting = forceCollect;
    state.manualStage=forceCollect?"sending":"";
    state.refreshStartedAt=Date.now();
    document.documentElement.dataset.portfolioManualSince = forceCollect ? String(state.refreshStartedAt) : "";
    const serial=++state.refreshSerial;
    const previousTimestamp = state.latest?.timestamp;
    // Automatic polling must not look like a never-ending manual spin.
    $("refreshButton").classList.toggle("is-loading",forceCollect);
    $("refreshButton").setAttribute("aria-busy", "true");
    setSync(forceCollect ? "正在重新採集五戶…" : "正在取得最新快照…");
    if (forceCollect && state.latest) renderFreshness();
    $("freshnessDetail").textContent = forceCollect ? "正在請求重新採集五戶，完成後顯示新的資料截止時間。" : "正在向資料來源查詢；完成後會顯示實際資料截止時間。";
    try {
    const onStage = stage => {
      if (serial!==state.refreshSerial || !state.collecting) return;
      state.manualStage=stage;
      setSync("已收到請求，正在核對五戶…");
      renderFreshness();
    };
    const onProgress = ({ latest, delivery, history }) => {
      if (serial !== state.refreshSerial || !state.collecting || latest.quality !== "complete") return;
      if (state.latest && timestamp(latest.timestamp) <= timestamp(state.latest.timestamp)) return;
      state.lastIssue="";
      state.latest = { ...latest, delivery };
      state.benchmarkPoints = history.points;
      const now=Date.now()+(delivery.clockOffsetMs||0);
      const range = days => history.points.filter(p => now - timestamp(p.timestamp) <= days*86400000);
      state.dayPoints=range(1);
      state.points=state.range==="all"?history.points:state.range==="24h"?state.dayPoints:range(parseInt(state.range,10));
      renderLatest();
      renderTodayPnl();
      window.portfolioRecords?.render(state.latest);
      renderBenchmark();
      setSync("已收到自動更新，等待手動採集確認…");
    };
    const results = await Promise.allSettled([
      getJson("/api/latest", { forceRefresh, forceCollect, onProgress, onStage }),
      getJson(`/api/history?range=${encodeURIComponent(state.range)}`),
      getJson("/api/history?range=24h"),
      getJson("/api/history?range=all"),
    ]);
    if(serial!==state.refreshSerial)return;
    state.collecting = false;
    let failures = 0;
    if (results[0].status === "fulfilled") {
      state.lastIssue = "";
      state.latest = results[0].value;
      renderLatest();
    } else {
      failures += 1;
      state.lastIssue = results[0].reason?.message || "連線失敗，將自動重試";
      if (!state.latest) renderConnectionError(state.lastIssue);
      else { state.latest.delivery = { ...(state.latest.delivery || {}), mode: "cached" }; renderFreshness(results[0].reason?.message); }
    }
    if (results[1].status === "fulfilled") {
      state.points = Array.isArray(results[1].value?.points) ? results[1].value.points : [];
      renderChart();
      renderHeroChange();
    } else {
      failures += 1;
      if (!state.points.length) renderChart();
    }
    if (results[2].status === "fulfilled") {
      state.dayPoints = Array.isArray(results[2].value?.points) ? results[2].value.points : [];
    } else {
      failures += 1;
    }
    if (results[3].status === "fulfilled") {
      state.benchmarkPoints = Array.isArray(results[3].value?.points) ? results[3].value.points : [];
    } else {
      failures += 1;
    }
    renderTodayPnl();
    window.portfolioRecords?.render(state.latest);
    renderBenchmark();
    const quality = state.latest?.quality;
    const ageMs = timestamp(state.latest?.timestamp) === null ? Infinity : Date.now() + (state.latest?.delivery?.clockOffsetMs || 0) - timestamp(state.latest.timestamp);
    if (failures === 0 && forceCollect && (state.latest?.delivery?.mode !== "direct" || state.latest?.delivery?.collected !== true || (previousTimestamp && timestamp(state.latest.timestamp) <= timestamp(previousTimestamp)))) setSync(`即時採集失敗 · ${state.latest?.delivery?.directError || "顯示上次快照"}`, true);
    else if (failures === 0 && forceCollect && quality === "complete" && ageMs < 90000) setSync(`五戶已刷新 · ${formatDate(state.latest.timestamp, true)}`);
    else if (failures === 0 && state.latest?.collector?.last_error) setSync(`未取得新資料 · ${state.latest.collector.last_error}`, true);
    else if (failures === 0 && state.latest?.delivery?.directError) setSync(state.latest.delivery.directError, true);
    else if (failures === 0 && (quality === "stale" || ageMs >= 3 * 60_000 || state.latest?.delivery?.mode === "cached")) setSync("資料較舊 · 顯示上次完整快照", true);
    else if (failures === 0 && (quality === "partial" || quality === "degraded")) setSync("部分帳戶未更新", true);
    else if (failures === 0 && quality === "loading") setSync("正在採集帳戶…");
    else if (failures === 0 && ageMs >= 60_000) setSync(`已檢查 · 最新快照 ${Math.floor(ageMs / 60_000)} 分鐘前`, true);
    else if (failures === 0 && forceRefresh && state.latest?.timestamp === previousTimestamp) setSync(`已檢查 · 尚無新快照（${formatDate(state.latest.timestamp, true)}）`);
    else if (failures === 0) setSync(`已同步 · ${formatDate(state.latest?.timestamp, true)}`);
    else if (failures === 1 && state.latest) setSync("部分資料未更新", true);
    else setSync(results.find((result) => result.status === "rejected")?.reason?.message || "連線失敗 · 顯示上次資料", true);
    } catch (error) {
      if(serial!==state.refreshSerial)return;
      state.collecting = false;
      setSync(`刷新失敗：${error?.message || "請稍後重試"}`, true);
      renderFreshness(error?.message || "刷新失敗");
    } finally {
      if(serial!==state.refreshSerial)return;
      $("refreshButton").classList.remove("is-loading");
      $("refreshButton").removeAttribute("aria-busy");
      state.busy = false;
      state.collecting = false;
      document.documentElement.dataset.portfolioManualSince = "";
      if(state.latest)renderFreshness();
    }
  }

  async function refreshHistory() {
    try {
      const data = await getJson(`/api/history?range=${encodeURIComponent(state.range)}`);
      state.points = Array.isArray(data?.points) ? data.points : [];
      renderChart();
      renderHeroChange();
    } catch {
      setSync("歷史曲線暫時無法更新", true);
    }
  }

  function renderConnectionError(message) {
    renderFreshness(message);
    $("accountGrid").innerHTML = '<div class="account-placeholder">無法連接資料服務；稍後會自動重試。</div>';
    $("derivativesBody").innerHTML = '<tr><td colspan="8" class="table-empty">等待資料服務</td></tr>';
    $("chartEmpty").querySelector("strong").textContent = "等待資料服務";
    $("chartEmpty").querySelector("span:last-child").textContent = "連線恢復後會自動更新，也可以按右上角刷新。";
  }

  function getAccounts() {
    return Array.isArray(state.latest?.accounts) ? state.latest.accounts : [];
  }

  function colorFor(id, index) {
    if (!state.accountColors.has(id)) state.accountColors.set(id, PALETTE[index % PALETTE.length]);
    return state.accountColors.get(id);
  }

  function statusInfo(account) {
    const raw = String(account.status || "").toLowerCase();
    const source = String(account.source || "").toLowerCase();
    const age = timestamp(account.asof) === null ? 0 : Date.now() - timestamp(account.asof);
    if (raw.includes("error") || raw.includes("fail")) return { label: "連線異常", className: "error" };
    if (raw.includes("manual") || source.includes("manual") || String(account.id).toLowerCase() === "okx2") {
      return age > 20 * 60_000 ? { label: "手動·待確認", className: "stale" } : { label: "手動基數", className: "manual" };
    }
    if (raw.includes("stale") || age > 20 * 60_000) return { label: "資料較舊", className: "stale" };
    if (raw.includes("estimate") || source.includes("estimate")) return { label: "估算", className: "estimated" };
    if (raw.includes("fixed") || source.includes("fixed")) return { label: "固定資產", className: "manual" };
    return { label: "已更新", className: "ok" };
  }

  function isManualOkx(account) {
    const id = String(account.id || "").toLowerCase();
    const name = String(account.name || "");
    return id === "okx2" || id === "okx_second" || (name.includes("第二") && name.toLowerCase().includes("okx"));
  }

  function renderLatest() {
    const data = state.latest || {};
    renderFreshness();
    window.portfolioScenario?.render(data);
    window.portfolioHoldings?.render(data);
    $("totalUsd").textContent = formatUsd(data.total_usd);
    $("totalBtc").textContent = formatBtc(data.total_btc_equiv);
    $("totalDelta").textContent = formatDelta(data.total_delta_btc);
    $("totalDelta").className = finite(data.total_delta_btc) < 0 ? "negative" : "positive";
    const theta = finite(data.total_theta_usd);
    $("totalTheta").textContent = formatTheta(theta);
    $("totalTheta").className = theta === null ? "" : theta < 0 ? "negative" : theta > 0 ? "positive" : "";
    const equityBtc = finite(data.total_btc_equiv);
    const deltaBtc = finite(data.total_delta_btc);
    $("deltaMultiple").textContent = "現貨、合約與期權方向合計";
    $("btcPrice").textContent = formatUsd(data.btc_usd);
    $("leverageValue").textContent = equityBtc && deltaBtc !== null ? `${(Math.abs(deltaBtc) / equityBtc).toFixed(2)}×` : "—";
    const equityUsd = finite(data.total_usd);
    const exposure = grossUsdExposure(data);
    const direction = directionalUsdExposure(data);
    if ($("usdLongExposure")) $("usdLongExposure").textContent = direction ? formatUsd(direction.longTotal) : "—";
    if ($("usdLongExposureCaption")) $("usdLongExposureCaption").textContent = direction
      ? `BTC ${formatUsd(direction.longBtcUsd)} ＋ 其他幣種 ${formatUsd(direction.longOtherUsd)}；各幣種先抵銷空單，期權按 Delta，不含現金及穩定幣${direction.unvalued ? `；另有 ${direction.unvalued} 筆未估值未計入` : ""}`
      : "等待完整 Delta 資料";
    $("usdDirectionalLeverage").textContent = equityUsd > 0 && direction ? `${(direction.total / equityUsd).toFixed(2)}×` : "—";
    $("usdDirectionalCaption").textContent = direction ? `BTC 方向 ${formatUsd(direction.btcUsd)} ＋ 其他幣種 ${formatUsd(direction.otherUsd)}，÷ 淨值 ${formatUsd(equityUsd)}；期權按 Delta${direction.unvalued ? `，${direction.unvalued} 筆未估值` : ""}` : "等待完整 Delta 資料";
    $("usdLeverage").textContent = equityUsd > 0 ? `${(exposure.total / equityUsd).toFixed(2)}×` : "—";
    $("usdLeverageCaption").textContent = `現貨 ${formatUsd(exposure.spot)} ＋ 合約 ${formatUsd(exposure.futures)} ＋ 期權完整名義 ${formatUsd(exposure.options)}，÷ 淨值 ${formatUsd(equityUsd)}；現金不計${exposure.unvalued ? `，${exposure.unvalued} 筆未估值餘額未計` : ""}`;
    $("latestTime").textContent = `資料時間 ${formatDate(data.timestamp)}（新加坡）`;
    renderFlowTracking();
    renderBtcDeltaBreakdown();
    renderAccounts();
    renderPositions();
    renderAssetMix();
    renderSeriesSelector();
    renderDerivatives();
    renderQuality();
    renderHeroChange();
    renderChart();
  }

  function renderFlowTracking() {
    const el = $("flowTracking");
    if (!el) return;
    const tracking = state.latest?.flow_tracking || {};
    const coverage = tracking.coverage || {};
    const names = {binance:"幣安",orbit:"OKX 星球",deribit:"Deribit",okx2:"OKX 現貨",bitfinex:"Bitfinex"};
    const coverageText = Object.entries(names).map(([id,name]) => `${name}：${coverage[id] === "ok" ? "自動讀流水" : coverage[id] === "unavailable" ? "流水讀取失敗" : "未接流水"}`).join(" · ");
    const internal = state.latest?.internal_transfers || [];
    const unpaired = state.latest?.external_flows || [];
    const rows = internal.map(row=>`<tr><td>${escapeHtml(names[row.from]||row.from)} → ${escapeHtml(names[row.to]||row.to)}</td><td>${formatQuantity(row.amount)} ${escapeHtml(row.asset||"BTC")}</td><td>${row.verified_automatically ? "交易流水配對完成" : "已登記"}</td></tr>`).join("");
    el.innerHTML = `<div class="position-small-note">從 2026-11-05 起追蹤；最後核對 ${escapeHtml(formatDate(tracking.checked_at))}。${escapeHtml(coverageText)}</div>
      <div class="table-scroll"><table><thead><tr><th>資金流</th><th>本金</th><th>狀態</th></tr></thead><tbody>${rows||'<tr><td colspan="3">尚無已配對的內轉</td></tr>'}</tbody></table></div>
      <div class="position-small-note">${unpaired.length} 筆已完成入出金尚未配成內轉，本金已從收益排除，之後配對會自動重算。${Number(tracking.unpriced_count)||0} 筆缺少轉帳時估值待核對。實際餘額照實顯示，費用仍計入損益。人工 OKX 現貨與 Bitfinex 暫不能保證自動識別。</div>`;
  }

  function renderBtcDeltaBreakdown() {
    const target = $("deltaBreakdown");
    const accounts = getAccounts();
    const totalDelta = finite(state.latest?.total_delta_btc);
    if (!accounts.length || totalDelta === null || accounts.some((account) => finite(account.delta_btc) === null)) {
      target.textContent = "等待五戶完整 BTC Delta 資料。";
      return;
    }
    const derivatives = Array.isArray(state.latest?.derivatives) ? state.latest.derivatives : [];
    const rows = accounts.map((account) => {
      const spot = (account.holdings || []).reduce((sum, holding) => holding.asset === "BTC" ? sum + (finite(holding.quantity) || 0) : sum, 0);
      let futures = 0;
      let options = 0;
      for (const position of derivatives) {
        if (position.account !== account.id || !String(position.instrument || "").toUpperCase().startsWith("BTC")) continue;
        const delta = finite(position.delta_btc) || 0;
        const kind = position.kind || (finite(position.market_value_usd) !== null ? "option" : "future");
        if (kind === "option") options += delta;
        else futures += delta;
      }
      return { name: account.name, spot, futures, options, adjustment: Number(account.delta_btc) - spot - futures - options, total: Number(account.delta_btc) };
    });
    const spot = rows.reduce((sum, row) => sum + row.spot, 0);
    const futures = rows.reduce((sum, row) => sum + row.futures, 0);
    const options = rows.reduce((sum, row) => sum + row.options, 0);
    const adjustment = totalDelta - spot - futures - options;
    const cells = (row) => `<tr><td>${escapeHtml(row.name)}</td><td class="num">${formatDeltaPrecise(row.spot)}</td><td class="num">${formatDeltaPrecise(row.options)}</td><td class="num">${formatDeltaPrecise(row.futures)}</td><td class="num">${formatDeltaPrecise(row.adjustment)}</td><td class="num">${formatDeltaPrecise(row.total)}</td></tr>`;
    const totalRow = { name: "五戶合計", spot, options, futures, adjustment, total: totalDelta };
    target.innerHTML = `<div class="delta-summary">
      <div class="delta-item"><span>BTC 現貨／抵押</span><strong>${formatDelta(spot)}</strong></div>
      <div class="delta-item"><span>BTC 期權 Delta</span><strong>${formatDelta(options)}</strong></div>
      <div class="delta-item"><span>BTC 合約 Delta</span><strong>${formatDelta(futures)}</strong></div>
    </div><div class="delta-total">五戶 BTC Delta <strong>${formatDeltaPrecise(totalDelta)}</strong></div>
    <div class="table-scroll"><table class="delta-table"><thead><tr><th>帳戶</th><th class="num">現貨／抵押</th><th class="num">期權</th><th class="num">合約</th><th class="num">口徑差額</th><th class="num">BTC Delta</th></tr></thead><tbody>${rows.map(cells).join("")}${cells(totalRow)}</tbody></table></div>
    <p class="delta-note">手機可左右滑動上表。期權按當前 Delta 折算；已付權利金不再作獨立 BTC 現貨 Delta，期權現值已計入帳戶淨值。BTC 合約按方向計入；ETH 等非 BTC 倉位不列入。口徑差額主要來自 Deribit 的幣本位期權 Delta 定義及逐項四捨五入。</p>`;
  }

  function renderAccounts() {
    const accounts = getAccounts();
    $("accountCount").textContent = `${accounts.length} 個帳戶 · 按來源時間顯示`;
    if (!accounts.length) {
      $("accountGrid").innerHTML = '<div class="account-placeholder">目前沒有帳戶資料。</div>';
      return;
    }
    $("accountGrid").innerHTML = accounts.map((account, index) => {
      const id = String(account.id || index);
      const positions = (state.latest?.derivatives || []).filter((row) => row.account === id);
      const accountFuturesUsd = futuresNotional(positions);
      const positionText = positions.length
        ? positions.map((row) => `<span>${escapeHtml(row.instrument)} · ${/short|sell/i.test(row.side || "") ? "空" : "多"} ${formatBtc(row.nominal_btc)}</span>`).join("")
        : "<span>無未平倉衍生品</span>";
      const status = statusInfo(account);
      const source = account.source ? `${escapeHtml(account.source)} · ` : "";
      const note = account.notes ? `<div class="account-note">${escapeHtml(account.notes)}</div>` : "";
      const edit = ""; // Public viewer is read-only; update the cash amount on the Mac.
      return `<article class="account-card${state.series === id ? " selected" : ""}" style="--card-color:${colorFor(id, index)}" data-account-id="${escapeHtml(id)}">
        <div class="account-card-header"><span class="account-name">${escapeHtml(account.name || id)}</span><span class="status-badge ${status.className}">${status.label}</span></div>
        <strong class="account-value">${formatUsd(account.usd)}</strong>
        <div class="account-detail"><span>等值 <b>${formatBtc(account.btc_equiv)}</b></span><span>BTC Delta <b>${formatDelta(account.delta_btc)}</b></span><span>期權 Theta <b class="${finite(account.theta_usd) < 0 ? "negative" : finite(account.theta_usd) > 0 ? "positive" : ""}">${formatTheta(account.theta_usd)}</b></span><span>BTC 方向倍數 <b>${finite(account.btc_equiv) > 0 && finite(account.delta_btc) !== null ? `${(Math.abs(Number(account.delta_btc)) / Number(account.btc_equiv)).toFixed(2)}×` : "—"}</b></span>${accountFuturesUsd > 0 ? `<span>期貨名義／本戶淨值 <b>${finite(account.usd) > 0 ? `${(accountFuturesUsd / Number(account.usd)).toFixed(2)}×` : "—"}</b></span>` : ""}</div>
        <div class="account-open-positions">${positionText}</div>
        <div class="account-source">${source}${escapeHtml(relativeTime(account.asof))}</div>
        ${note}${edit}
      </article>`;
    }).join("");
    $("accountGrid").querySelectorAll("[data-manual-edit]").forEach((button) => button.addEventListener("click", openManualDialog));
  }



  function renderAssetMix() {
    const target = $("assetMix");
    const total = finite(state.latest?.total_usd);
    const accounts = getAccounts();
    if (!total || !accounts.length) {
      target.textContent = "等待五戶完整資產資料。";
      return;
    }
    const amounts = new Map();
    const quantities = new Map();
    let valuedHoldings = 0;
    for (const account of accounts) for (const row of (account.holdings || [])) {
      if (row.asset === "淨值調整") continue;
      const asset = String(row.asset || "其他").toUpperCase();
      const value = finite(row.usd);
      const quantity = finite(row.quantity);
      if (value !== null) { amounts.set(asset, (amounts.get(asset) || 0) + value); valuedHoldings += value; }
      if (quantity !== null) quantities.set(asset, (quantities.get(asset) || 0) + quantity);
    }
    const derivatives = Array.isArray(state.latest?.derivatives) ? state.latest.derivatives : [];
    const optionValue = derivatives.reduce((sum, row) => sum + (finite(row.market_value_usd) || 0), 0);
    const primary = ["BTC", "USD", "USDC", "USDT", "BNB"];
    const otherValue = [...amounts.entries()].filter(([asset]) => !primary.includes(asset)).reduce((sum, [, value]) => sum + value, 0);
    const rows = primary.map((asset) => ({ name: asset, usd: amounts.get(asset) || 0, quantity: quantities.get(asset), color: ({ BTC: "#f4b75f", USD: "#7cceb2", USDC: "#8daff1", USDT: "#71c9a0", BNB: "#e6c66d" })[asset] }));
    rows.push({ name: "BTC 期權", usd: optionValue, quantity: null, color: "#bd9af3" });
    if (otherValue >= 10) rows.push({ name: "其他幣種", usd: otherValue, quantity: null, color: "#b4c4c2" });
    const remainder = total - valuedHoldings - optionValue;
    if (remainder >= 10) rows.push({ name: "未拆分／估值差額", usd: remainder, quantity: null, color: "#6f898a" });
    const visible = rows.filter((row) => row.usd >= 10).sort((a, b) => b.usd - a.usd);
    const bar = visible.map((row) => `<span style="width:${Math.min(100, row.usd / total * 100).toFixed(4)}%;background:${row.color}" title="${escapeHtml(row.name)} ${(row.usd / total * 100).toFixed(1)}%"></span>`).join("");
    const list = visible.map((row) => `<div class="mix-row"><span class="mix-name"><i style="background:${row.color}"></i>${escapeHtml(row.name)}</span><span>${row.quantity === null || row.quantity === undefined ? "市值" : formatQuantity(row.quantity)}</span><strong>${formatUsd(row.usd)}</strong><b>${(row.usd / total * 100).toFixed(1)}%</b></div>`).join("");
    target.innerHTML = `<div class="mix-bar" aria-label="持有資產市值占比">${bar}</div><div class="mix-list">${list}</div><p class="mix-note">占比以五戶淨值 ${formatUsd(total)} 為分母；小於 $10 的資產不逐項列出。期權按市值列示，合約名義不計入；小額及估值調整見下方逐項對帳。</p>`;
  }

  function renderBenchmark() {
    const target = $("btcBenchmark");
    const latest = state.latest;
    const currentUsd = latest ? adjustedTotal(latest) : null;
    const currentPrice = finite(latest?.btc_usd);
    const first = state.benchmarkPoints.find((point) => finite(point.total_usd) > 0 && finite(point.total_btc_equiv) > 0 && timestamp(point.timestamp) !== null);
    if (!first || currentUsd === null || !currentPrice || timestamp(latest?.timestamp) === null) {
      target.textContent = "需要完整起點與目前快照，才能對比 BTC。";
      return;
    }
    const startUsd = adjustedTotal(first);
    const startPrice = Number(first.total_usd) / Number(first.total_btc_equiv);
    const ownReturn = currentUsd / startUsd - 1;
    const btcReturn = currentPrice / startPrice - 1;
    const excess = ownReturn - btcReturn;
    const btcHoldValue = startUsd * currentPrice / startPrice;
    const ownChange = currentUsd - startUsd;
    const btcChange = btcHoldValue - startUsd;
    const signedPct = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "always" });
    const percent = (value) => `${signedPct.format(value * 100)}%`;
    const roundedExcess = Number((excess * 100).toFixed(2));
    const status = roundedExcess > 0 ? "淨值變動暫時跑贏 BTC" : roundedExcess < 0 ? "淨值變動暫時落後 BTC" : "目前與 BTC 基本持平";
    const series = state.benchmarkPoints.filter((point) => finite(point.total_usd) > 0 && finite(point.total_btc_equiv) > 0 && timestamp(point.timestamp) !== null)
      .map((point) => ({ t: timestamp(point.timestamp), own: adjustedTotal(point) / startUsd * 100, btc: (Number(point.total_usd) / Number(point.total_btc_equiv)) / startPrice * 100 }));
    series.push({ t: timestamp(latest.timestamp), own: currentUsd / startUsd * 100, btc: currentPrice / startPrice * 100 });
    series.sort((a, b) => a.t - b.t);
    const times = series.map((point) => point.t), values = series.flatMap((point) => [point.own, point.btc]);
    const minT = Math.min(...times), maxT = Math.max(...times), minV = Math.min(...values), maxV = Math.max(...values);
    const pad = Math.max(0.05, (maxV - minV) * 0.12);
    const x = (t) => 10 + (t - minT) / Math.max(1, maxT - minT) * 580;
    const y = (v) => 110 - (v - (minV - pad)) / (maxV - minV + 2 * pad) * 100;
    const line = (key) => series.map((point, index) => `${index ? "L" : "M"}${x(point.t).toFixed(1)},${y(point[key]).toFixed(1)}`).join(" ");
    const benchmarkChart = series.length > 1 ? `<div class="benchmark-chart" role="img" aria-label="五戶組合與 BTC 自起點 100 的淨值對比"><svg viewBox="0 0 600 120" preserveAspectRatio="none" aria-hidden="true"><line x1="10" x2="590" y1="${y(100).toFixed(1)}" y2="${y(100).toFixed(1)}" stroke="#46615f" stroke-dasharray="4 5"/><path d="${line("own")}" fill="none" stroke="#70e7bf" stroke-width="2.5"/><path d="${line("btc")}" fill="none" stroke="#f4b75f" stroke-width="2.5"/></svg><div class="benchmark-legend"><span><i class="own"></i>五戶組合</span><span><i class="btc"></i>BTC</span><span>起點均為 100</span></div></div>` : "";
    target.innerHTML = `<div class="benchmark-grid">
      <div class="benchmark-card"><span>五戶組合</span><strong class="${ownReturn < 0 ? "down" : "up"}">${percent(ownReturn)}</strong><small>淨值變動 ${signedUsdFormat.format(ownChange)}</small></div>
      <div class="benchmark-card"><span>等額買入並持有 BTC</span><strong class="${btcReturn < 0 ? "down" : "up"}">${percent(btcReturn)}</strong><small>同額起點變動 ${signedUsdFormat.format(btcChange)}</small></div>
      <div class="benchmark-card benchmark-excess"><span>相對 BTC</span><strong class="${roundedExcess < 0 ? "down" : roundedExcess > 0 ? "up" : ""}">${roundedExcess > 0 ? "+" : ""}${roundedExcess.toFixed(2)} 個百分點</strong><small>${status}</small></div>
    </div>${benchmarkChart}<div class="benchmark-period">起點 ${formatDate(first.timestamp)} · 五戶 ${formatUsd(startUsd)} · BTC ${formatUsd(startPrice)}／枚；截至 ${formatDate(latest.timestamp)} · BTC ${formatUsd(currentPrice)}／枚</div>
    <p class="benchmark-caveat">此為扣除已識別本金流後的變動參考，並非時間加權報酬率；自動追蹤從 2026-11-05 起算，未接流水的帳戶仍可能受未登記入出金影響。</p>`;
  }

  function renderTodayPnl() {
    const target = $("todayPnl");
    const latest = state.latest;
    const latestMs = timestamp(latest?.timestamp);
    const latestUsd = latest ? adjustedTotal(latest, "usd") : null;
    const latestBtc = latest ? adjustedTotal(latest, "btc") : null;
    if (latestMs === null || latestUsd === null || latestBtc === null) {
      target.innerHTML = '<div class="today-unavailable">等待五戶完整淨值快照。</div>';
      return;
    }
    // Beijing 08:00 is 00:00 UTC. The trading day continues until the next 08:00.
    const latestDate = new Date(latestMs);
    const boundary = Date.UTC(latestDate.getUTCFullYear(), latestDate.getUTCMonth(), latestDate.getUTCDate());
    const points = state.dayPoints.filter((point) => timestamp(point.timestamp) !== null && finite(point.total_usd) !== null && finite(point.total_btc_equiv) !== null)
      .sort((a, b) => timestamp(a.timestamp) - timestamp(b.timestamp));
    const before = [...points].reverse().find((point) => timestamp(point.timestamp) <= boundary);
    const after = points.find((point) => timestamp(point.timestamp) >= boundary);
    const windowMs = 10 * 60_000;
    if (!before || !after || boundary - timestamp(before.timestamp) > windowMs || timestamp(after.timestamp) - boundary > windowMs) {
      target.innerHTML = '<div class="today-unavailable">缺少北京時間 08:00 前後的完整快照，今日浮盈暫不計算。<small>不以昨日收盤或首筆晚到資料冒充 08:00 基準。</small></div>';
      return;
    }
    const a = timestamp(before.timestamp);
    const b = timestamp(after.timestamp);
    const weight = a === b ? 0 : (boundary - a) / (b - a);
    const blend = (x, y) => x + (y - x) * weight;
    const baseUsd = blend(adjustedTotal(before, "usd"), adjustedTotal(after, "usd"));
    const baseBtc = blend(adjustedTotal(before, "btc"), adjustedTotal(after, "btc"));
    const basePrice = blend(Number(before.total_usd) / Number(before.total_btc_equiv), Number(after.total_usd) / Number(after.total_btc_equiv));
    if (!basePrice || !Number.isFinite(basePrice)) {
      target.innerHTML = '<div class="today-unavailable">08:00 基準的 BTC 換算價無效，暫不計算。</div>';
      return;
    }
    const signedBtc = new Intl.NumberFormat("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 8, signDisplay: "exceptZero" });
    const signedUsdCents = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "exceptZero" });
    const signed = (value, unit) => unit === "btc" ? `${signedBtc.format(value)} BTC` : signedUsdCents.format(value);
    const cls = (value) => value < 0 ? "down" : value > 0 ? "up" : "flat";
    const pct = (change, base) => base ? `${new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "always" }).format(change / base * 100)}%` : "—";
    const usdChange = latestUsd - baseUsd;
    const btcChange = latestBtc - baseBtc;
    const accounts = getAccounts();
    const changes = accounts.map((account) => {
      const first = finite(pointPerformance(before).accounts_usd?.[account.id] ?? before.accounts?.[account.id]);
      const second = finite(pointPerformance(after).accounts_usd?.[account.id] ?? after.accounts?.[account.id]);
      const nowUsd = finite(latest.performance?.accounts_usd?.[account.id] ?? account.usd);
      const nowBtc = finite(latest.performance?.accounts_btc?.[account.id] ?? account.btc_equiv);
      if (first === null || second === null || nowUsd === null || nowBtc === null) return null;
      const startUsd = blend(first, second);
      const startBtc = blend(Number(pointPerformance(before).accounts_btc[account.id]), Number(pointPerformance(after).accounts_btc[account.id]));
      return { name: account.name || account.id, usdCents: Math.round((nowUsd - startUsd) * 100), btcSats: Math.round((nowBtc - startBtc) * 1e8) };
    });
    const totalUsdCents = Math.round(usdChange * 100);
    const totalBtcSats = Math.round(btcChange * 1e8);
    const completeRows = changes.every(Boolean);
    const roundingUsdCents = completeRows ? totalUsdCents - changes.reduce((sum, row) => sum + row.usdCents, 0) : 0;
    const roundingBtcSats = completeRows ? totalBtcSats - changes.reduce((sum, row) => sum + row.btcSats, 0) : 0;
    const rows = completeRows ? changes.map((row) => `<tr><td>${escapeHtml(row.name)}</td><td class="num ${cls(row.usdCents)}">${signed(row.usdCents / 100, "usd")}</td><td class="num ${cls(row.btcSats)}">${signed(row.btcSats / 1e8, "btc")}</td></tr>`).join("")
      + ((roundingUsdCents || roundingBtcSats) ? `<tr><td>逐項四捨五入差額</td><td class="num">${signed(roundingUsdCents / 100, "usd")}</td><td class="num">${signed(roundingBtcSats / 1e8, "btc")}</td></tr>` : "")
      : '<tr><td colspan="3">個別帳戶基準不完整</td></tr>';
    const totalRow = `<tr class="today-total"><td>五戶合計</td><td class="num ${cls(totalUsdCents)}">${signed(totalUsdCents / 100, "usd")}</td><td class="num ${cls(totalBtcSats)}">${signed(totalBtcSats / 1e8, "btc")}</td></tr>`;
    const approximated = a !== boundary || b !== boundary;
    const baselineNote = approximated ? `08:00 基準由 ${formatDate(before.timestamp, true)} 與 ${formatDate(after.timestamp, true)} 快照內插估算` : "08:00 完整快照基準";
    target.innerHTML = `<div class="today-metrics">
      <div class="today-metric"><span>美元本位 · 今日變動</span><strong class="${cls(usdChange)}">${signed(totalUsdCents / 100, "usd")}</strong><small>${pct(usdChange, baseUsd)} · 08:00 淨值 ${formatUsdCents(baseUsd)}</small></div>
      <div class="today-metric"><span>BTC 本位 · 今日變動</span><strong class="${cls(btcChange)}">${signed(totalBtcSats / 1e8, "btc")}</strong><small>${pct(btcChange, baseBtc)} · 08:00 淨值 ${formatBtc(baseBtc)}</small></div>
    </div><div class="today-baseline">${baselineNote} · 截至 ${formatDate(latest.timestamp)}（北京時間）</div>
    <div class="today-table-wrap"><table class="today-table"><thead><tr><th>帳戶</th><th class="num">美元本位</th><th class="num">BTC 本位</th></tr></thead><tbody>${rows}${totalRow}</tbody></table></div>
    <p class="today-caveat">按帳戶淨值差額計算，已包含市值及浮盈虧；已排除識別到的轉帳、入金與提現本金；手續費仍計入損益。未接流水或待核對的事件會標示在資金流區塊。BTC 本位按各時點 BTC 價換算。</p>`;
  }

  function renderPositions() {
    const accounts = getAccounts();
    const derivatives = Array.isArray(state.latest?.derivatives) ? state.latest.derivatives : [];
    if (!accounts.length) {
      $("accountPositions").textContent = "暫無帳戶持倉資料";
      $("aggregatePositions").textContent = "暫無可匯總的帳戶資料";
      return;
    }
    $("accountPositions").innerHTML = accounts.map((account) => {
      const holdings = Array.isArray(account.holdings) ? account.holdings : [];
      const adjustment = holdings.filter((row) => row.asset === "淨值調整").reduce((sum, row) => sum + (finite(row.usd) || 0), 0);
      const assetHoldings = holdings.filter((row) => row.asset !== "淨值調整");
      const visibleHoldings = assetHoldings.filter((row) => finite(row.usd) !== null && Math.abs(Number(row.usd)) >= 10);
      const hiddenCount = assetHoldings.length - visibleHoldings.length;
      const positions = derivatives.filter((row) => row.account === account.id);
      const cashRows = visibleHoldings.length ? visibleHoldings.map((row) => `<tr><td>${escapeHtml(row.wallet)}</td><td>${escapeHtml(row.asset)}</td><td>${formatQuantity(row.quantity)}</td><td>${formatUsdCents(row.usd)}</td><td>${row.note ? escapeHtml(row.note) : "—"}</td></tr>`).join("") : '<tr><td colspan="5" class="table-empty">沒有估值達 $10 的餘額</td></tr>';
      const derivativeRows = positions.length ? positions.map((row) => `<tr><td>${escapeHtml(row.instrument)}</td><td>${escapeHtml(row.side)}</td><td>${formatBtc(row.nominal_btc)}</td><td>${formatUsdCents(row.market_value_usd ?? row.unrealized_pnl_usd)}</td><td>${formatDelta(row.delta_btc)}</td><td>${formatPositionTheta(row)}</td></tr>`).join("") : '<tr><td colspan="6" class="table-empty">無未平倉衍生品</td></tr>';
      return `<details class="account-position" open><summary><strong>${escapeHtml(account.name)}</strong><span>淨值 ${formatUsd(account.usd)} · ${visibleHoldings.length} 筆主要資產 · ${positions.length} 筆衍生品</span></summary>
        <div class="position-subtitle">現貨／錢包餘額 <small>幣種估值供核對；不可再加到帳戶淨值</small></div>
        <div class="table-scroll"><table><thead><tr><th>錢包</th><th>幣種</th><th>數量</th><th>估值 USD</th><th>說明</th></tr></thead><tbody>${cashRows}</tbody></table></div>
        ${hiddenCount ? `<div class="position-small-note">已隱藏 ${hiddenCount} 筆低於 $10 或未估值的小額餘額；帳戶淨值仍包含它們。</div>` : ""}
        ${Math.abs(adjustment) >= 1 ? `<div class="position-small-note">錢包估值差額 ${formatUsd(adjustment)} 已包含於帳戶淨值；這不是持倉。</div>` : ""}
        <div class="position-subtitle">合約／期權 <small>名義是曝險；市值或浮盈虧已計入淨值</small></div>
        <div class="table-scroll"><table><thead><tr><th>合約</th><th>方向</th><th>名義 BTC</th><th>市值／浮盈虧</th><th>BTC Delta</th><th>Theta／天</th></tr></thead><tbody>${derivativeRows}</tbody></table></div>
      </details>`;
    }).join("");
    const groups = new Map();
    for (const account of accounts) for (const row of (account.holdings || [])) {
      if (row.asset === "淨值調整") continue;
      const asset = String(row.asset || "未知");
      if (!groups.has(asset)) groups.set(asset, { quantity: 0, hasQuantity: false, usd: 0, partial: false, accounts: new Set() });
      const group = groups.get(asset);
      const qty = finite(row.quantity), usd = finite(row.usd);
      if (qty !== null) { group.quantity += qty; group.hasQuantity = true; }
      if (usd !== null) group.usd += usd; else group.partial = true;
      group.accounts.add(account.name);
    }
    const majorAssets = [...groups.entries()].filter(([, row]) => Math.abs(row.usd) >= 10).sort((a, b) => Math.abs(b[1].usd) - Math.abs(a[1].usd));
    const minorAssets = [...groups.entries()].filter(([, row]) => Math.abs(row.usd) < 10);
    const hiddenAssets = minorAssets.length;
    const toCents = (value) => Math.round(value * 100);
    const majorCents = majorAssets.reduce((sum, [, row]) => sum + toCents(row.usd), 0);
    const minorCents = minorAssets.reduce((sum, [, row]) => sum + toCents(row.usd), 0);
    const totalAdjustment = accounts.flatMap((account) => account.holdings || []).filter((row) => row.asset === "淨值調整").reduce((sum, row) => sum + (finite(row.usd) || 0), 0);
    const adjustmentCents = toCents(totalAdjustment);
    const nominal = derivatives.reduce((sum, row) => sum + (finite(row.nominal_btc) || 0), 0);
    const optionValue = derivatives.reduce((sum, row) => sum + (finite(row.market_value_usd) || 0), 0);
    const optionCents = toCents(optionValue);
    const futuresPnl = derivatives.reduce((sum, row) => sum + (finite(row.unrealized_pnl_usd) || 0), 0);
    const totalCents = toCents(Number(state.latest.total_usd));
    const residualCents = totalCents - majorCents - minorCents - optionCents - adjustmentCents;
    const optionAccounts = [...new Set(derivatives.filter((row) => finite(row.market_value_usd) !== null).map((row) => accounts.find((account) => account.id === row.account)?.name || row.account))];
    const assetRows = majorAssets.map(([asset, row]) => `<tr><td>${escapeHtml(asset)}</td><td>${row.hasQuantity ? formatQuantity(row.quantity) : "—"}</td><td>${formatUsdCents(row.usd)}${row.partial ? " <small>部分未估值</small>" : ""}</td><td>${[...row.accounts].map(escapeHtml).join("、")}</td></tr>`).join("");
    const reconcileRows = `${optionCents ? `<tr class="reconcile-component"><td>BTC 期權市值</td><td>—</td><td>${formatUsdCents(optionCents / 100)}</td><td>${optionAccounts.map(escapeHtml).join("、")}</td></tr>` : ""}
      <tr class="reconcile-component"><td>小額資產</td><td>${hiddenAssets} 種未逐項列出</td><td>${formatUsdCents(minorCents / 100)}</td><td>已計入各戶淨值</td></tr>
      <tr class="reconcile-component"><td>錢包估值調整</td><td>非幣種持倉</td><td>${formatUsdCents(adjustmentCents / 100)}</td><td>幣安等錢包總額與逐幣明細差額</td></tr>
      <tr class="reconcile-component"><td>其他估值差額</td><td>未拆分／不同來源報價</td><td>${formatUsdCents(residualCents / 100)}</td><td>使逐項合計與五戶淨值一致</td></tr>
      <tr class="reconcile-total"><td>五戶總淨值</td><td>${formatBtc(state.latest.total_btc_equiv)} 等值</td><td>${formatUsdCents(totalCents / 100)}</td><td>以上各行相加</td></tr>`;
    const allocationTotal = finite(state.latest.total_usd) || 0;
    const allocation = accounts.map((account, index) => ({ name: account.name, share: allocationTotal > 0 ? Math.max(0, Number(account.usd) / allocationTotal * 100) : 0, color: colorFor(String(account.id || index), index) }));
    const allocationBar = allocation.map((row) => `<span style="width:${row.share.toFixed(4)}%;background:${row.color}" title="${escapeHtml(row.name)} ${row.share.toFixed(1)}%"></span>`).join("");
    const allocationLegend = allocation.map((row) => `<span><i style="background:${row.color}"></i>${escapeHtml(row.name)} ${row.share.toFixed(1)}%</span>`).join("");
    const accountRows = accounts.map((account) => `<tr><td>${escapeHtml(account.name)}</td><td>${formatUsdCents(account.usd)}</td><td>${formatBtc(account.btc_equiv)}</td><td>${formatDelta(account.delta_btc)}</td><td>${formatTheta(account.theta_usd)}</td><td>${finite(account.btc_equiv) > 0 && finite(account.delta_btc) !== null ? `${(Math.abs(Number(account.delta_btc)) / Number(account.btc_equiv)).toFixed(2)}×` : "—"}</td></tr>`).join("");
    const exposure = grossUsdExposure(state.latest);
    const direction = directionalUsdExposure(state.latest);
    const usdLeverage = allocationTotal > 0 ? `${(exposure.total / allocationTotal).toFixed(2)}×` : "—";
    const directionLeverage = allocationTotal > 0 && direction ? `${(direction.total / allocationTotal).toFixed(2)}×` : "—";
    const otherDirection = direction ? [...direction.byAsset.entries()].map(([asset, usd]) => `${escapeHtml(asset)} ${formatUsdCents(Math.abs(usd))}`).join(" ＋ ") : "—";
    $("aggregatePositions").innerHTML = `<div class="position-subtitle">五戶淨值對帳 <small>權威合計 ${formatUsdCents(state.latest.total_usd)}／${formatBtc(state.latest.total_btc_equiv)}</small></div><div class="table-scroll"><table><thead><tr><th>帳戶</th><th>淨值 USD</th><th>BTC 等值</th><th>BTC Delta</th><th>期權 Theta／天</th><th>BTC 方向倍數</th></tr></thead><tbody>${accountRows}</tbody></table></div><div class="allocation"><div class="allocation-title">按帳戶淨值分布</div><div class="allocation-bar" aria-label="五戶資產占比">${allocationBar}</div><div class="allocation-legend">${allocationLegend}</div></div>
      <div class="position-subtitle">資產與淨值逐項對帳 <small>幣種餘額＋期權市值＋估值調整＝五戶總淨值；金額顯示到美分</small></div><div class="table-scroll"><table class="reconcile-table"><thead><tr><th>構成項目</th><th>實際數量／等值</th><th>計入淨值 USD</th><th>涉及帳戶／說明</th></tr></thead><tbody>${assetRows}${reconcileRows}</tbody></table></div>
      <div class="position-reconcile">全倉美元方向槓桿率 ${directionLeverage} · BTC Delta 等值 ${formatUsdCents(direction?.btcUsd)} ＋ ${otherDirection}；÷ 淨值 ${formatUsdCents(allocationTotal)}<small>期權按 Delta 計入 BTC 方向；非 BTC 幣種各自淨額取絕對值。${direction?.unvalued ? `另有 ${direction.unvalued} 筆未估值方向餘額未計入。` : ""}</small></div>
      <div class="position-reconcile">全倉美元名義倉位倍數 ${usdLeverage} · 現貨 ${formatUsdCents(exposure.spot)} ＋ 合約 ${formatUsdCents(exposure.futures)} ＋ 期權完整名義 ${formatUsdCents(exposure.options)} ＝ 名義 ${formatUsdCents(exposure.total)}；÷ 淨值 ${formatUsdCents(allocationTotal)}<small>現貨不含美元及穩定幣；期權完整名義高於其 Delta 等值，這是兩個倍數差異的主要來源。${exposure.unvalued ? `另有 ${exposure.unvalued} 筆未估值餘額未計入。` : ""}名義倍數不是強平槓桿。</small></div>
      <div class="position-reconcile">衍生品 ${derivatives.length} 筆 · 名義 ${formatBtc(nominal)} · 期權市值 ${formatUsdCents(optionValue)} · 合約浮盈虧 ${formatUsdCents(futuresPnl)} · 全倉 BTC Delta ${formatDelta(state.latest.total_delta_btc)} · 期權 Theta ${formatTheta(state.latest.total_theta_usd)}<small>只加期權。負數是時間在消耗權利金；合約、現貨和放貸沒有 Theta，記 0。期權市值已在上方對帳表；合約浮盈虧已在錢包淨值，兩者均不再重複相加。BTC 現貨數量與 BTC 等值淨值是兩種不同口徑。</small></div>`;
  }

  function renderSeriesSelector() {
    const accounts = getAccounts();
    const buttons = [{ id: "total", name: "五戶合計", color: TOTAL_COLOR }, ...accounts.map((account, index) => ({
      id: String(account.id || index), name: String(account.name || account.id || `帳戶 ${index + 1}`), color: colorFor(String(account.id || index), index),
    }))];
    if (!buttons.some((item) => item.id === state.series)) state.series = "total";
    $("seriesSelector").innerHTML = buttons.map((item) => `<button type="button" class="series-button${item.id === state.series ? " selected" : ""}" data-series="${escapeHtml(item.id)}" aria-pressed="${item.id === state.series}"><span class="series-swatch" style="--series-color:${item.color}"></span>${escapeHtml(item.name)}</button>`).join("");
    $("seriesSelector").querySelectorAll("[data-series]").forEach((button) => button.addEventListener("click", () => {
      state.series = button.dataset.series;
      renderSeriesSelector();
      renderAccounts();
      renderChart();
    }));
  }

  function renderDerivatives() {
    const items = Array.isArray(state.latest?.derivatives) ? state.latest.derivatives : [];
    $("derivativesCount").textContent = `${items.length} 筆未平倉`;
    if (!items.length) {
      $("derivativesBody").innerHTML = '<tr><td colspan="8" class="table-empty">目前沒有可顯示的衍生品倉位。</td></tr>';
      return;
    }
    $("derivativesBody").innerHTML = items.map((item) => {
      const side = String(item.side || "");
      const short = /short|sell|空|賣/i.test(side);
      const delta = finite(item.delta_btc);
      const pnl = finite(item.unrealized_pnl_usd);
      const value = finite(item.market_value_usd) !== null
        ? formatUsdCents(item.market_value_usd)
        : pnl !== null ? `${usdCentsFormat.format(pnl)} <small>浮盈虧</small>` : "—";
      return `<tr><td>${escapeHtml(item.account || "—")}</td><td class="instrument-cell">${escapeHtml(item.instrument || "—")}</td><td><span class="side-badge${short ? " short" : ""}">${escapeHtml(side || "—")}</span></td><td class="num">${finite(item.nominal_btc) === null ? "—" : btcFormat.format(Number(item.nominal_btc))}</td><td class="num">${formatUsdCents(item.notional_usd)}</td><td class="num">${value}</td><td class="num ${delta === null ? "" : delta < 0 ? "delta-negative" : "delta-positive"}">${formatDelta(delta)}</td><td class="num">${formatPositionTheta(item)}</td></tr>`;
    }).join("");
  }

  function renderQuality() {
    const quality = state.latest?.quality;
    const missing = getAccounts().filter((account) => ["error", "stale"].includes(statusInfo(account).className));
    if (quality === "stale") {
      $("qualityNote").textContent = state.latest?.collector?.last_error || "本輪採集未完成；頁面顯示上次完整快照，請留意上方資料時間。";
    } else if (missing.length) {
      $("qualityNote").textContent = `${missing.map((account) => account.name).join("、")}資料較舊或暫時不可用；合計請以各戶時間為準。`;
    } else if (quality === "complete") {
      $("qualityNote").textContent = "五戶資料已更新；手動帳戶仍請以你確認的現貨數量為準。";
    } else if (quality === "partial" || quality === "degraded") {
      $("qualityNote").textContent = "部分帳戶資料未及時更新；請查看各戶來源與時間。";
    } else if (typeof quality === "string" && quality.trim()) {
      $("qualityNote").textContent = quality;
    } else if (quality && typeof quality.note === "string" && quality.note.trim()) {
      $("qualityNote").textContent = quality.note;
    } else {
      $("qualityNote").textContent = "各帳戶估值以資料來源與時間標示為準。";
    }
  }

  function renderHeroChange() {
    const points = [...state.points].filter((point) => finite(point.total_usd) !== null && timestamp(point.timestamp) !== null).sort((a, b) => timestamp(a.timestamp) - timestamp(b.timestamp));
    const el = $("heroChange");
    if (points.length < 2) {
      el.textContent = "歷史資料收集中";
      el.className = "change-pill neutral";
      return;
    }
    const first = adjustedTotal(points[0]);
    const last = adjustedTotal(points[points.length - 1]);
    const change = last - first;
    const pct = first === 0 ? "" : ` (${change >= 0 ? "+" : ""}${((change / first) * 100).toFixed(2)}%)`;
    el.textContent = `自 ${formatDate(points[0].timestamp)} 扣入出金變動 ${signedUsdFormat.format(change)}${pct}`;
    el.className = `change-pill${change < 0 ? " negative" : ""}`;
  }

  function svgElement(tag, attrs = {}, text = "") {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
    if (text) el.textContent = text;
    return el;
  }

  function pointPerformance(point) {
    if (point.performance) return point.performance;
    const price = Number(point.total_usd) / Number(point.total_btc_equiv);
    const usd = { ...point.accounts };
    const btc = Object.fromEntries(Object.entries(usd).map(([id, value]) => [id, Number(value) / price]));
    for (const row of state.latest?.internal_transfers || []) {
      for (const [id, stamp, sign] of [[row.from, row.debited_at, -1], [row.to, row.credited_at, 1]]) {
        if (stamp && timestamp(point.timestamp) >= timestamp(stamp) && id in usd) {
          usd[id] -= sign * Number(row.usd_value ?? Number(row.amount) * Number(row.btc_usd));
          btc[id] -= sign * Number(row.btc_value ?? row.amount);
        }
      }
    }
    for (const row of state.latest?.external_flows || []) {
      if (timestamp(point.timestamp) >= timestamp(row.timestamp) && row.account in usd) {
        usd[row.account] -= Number(row.usd);
        btc[row.account] -= Number(row.btc);
      }
    }
    return { accounts_usd: usd, accounts_btc: btc, total_usd: Object.values(usd).reduce((a,b)=>a+Number(b),0), total_btc: Object.values(btc).reduce((a,b)=>a+Number(b),0) };
  }

  function adjustedTotal(point, unit = "usd") {
    const value = pointPerformance(point);
    return finite(unit === "usd" ? value.total_usd : value.total_btc);
  }

  function chartValue(point) {
    if (state.series === "total") return adjustedTotal(point, state.currency);
    const adjusted = pointPerformance(point);
    if (adjusted) return finite(state.currency === "usd" ? adjusted.accounts_usd?.[state.series] : adjusted.accounts_btc?.[state.series]);
    const dollars = finite(point.accounts?.[state.series]);
    if (dollars === null) return null;
    if (state.currency === "usd") return dollars;
    const totalUsd = finite(point.total_usd);
    const totalBtc = finite(point.total_btc_equiv);
    if (totalUsd === null || totalBtc === null || totalUsd <= 0 || totalBtc <= 0) return null;
    return dollars / (totalUsd / totalBtc);
  }

  function axisValue(value) {
    if (state.currency === "btc") return `${value.toFixed(value < 1 ? 3 : 2)} BTC`;
    return `$${new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value)}`;
  }

  function chartDisplayValue(value) {
    return state.currency === "usd" ? formatUsd(value) : formatBtc(value);
  }

  function clearChart() {
    $("chartLine").setAttribute("d", "");
    $("chartArea").setAttribute("d", "");
    $("chartGrid").replaceChildren();
    $("chartLabels").replaceChildren();
    $("chartCrosshair").setAttribute("visibility", "hidden");
    $("chartHoverDot").setAttribute("visibility", "hidden");
    $("chartTooltip").hidden = true;
    state.chartPoints = [];
  }

  function renderChart() {
    clearChart();
    const source = [...state.points].map((point) => ({ timestamp: timestamp(point.timestamp), value: chartValue(point) }))
      .filter((point) => point.timestamp !== null && point.value !== null)
      .sort((a, b) => a.timestamp - b.timestamp);
    const selected = state.series === "total" ? "五戶合計" : getAccounts().find((account) => String(account.id) === state.series)?.name || "帳戶";
    $("chartPointCount").textContent = source.length ? `${source.length} 筆快照 · ${selected}` : `尚無${selected}曲線資料`;
    $("chartSubtitle").textContent = `${selected} · ${state.currency.toUpperCase()} 計價 · 已扣除識別到的入出金本金，保留實際手續費。`;
    if (source.length < 2) {
      $("chartEmpty").hidden = false;
      $("chartEmpty").querySelector("strong").textContent = source.length === 1 ? "已收到第一筆快照" : "資金曲線開始記錄中";
      $("chartEmpty").querySelector("span:last-child").textContent = source.length === 1 ? "下一筆有效快照寫入後，就會出現真實曲線。" : "收到至少兩筆有效快照後，這裡會顯示真實曲線。";
      $("chartRegion").setAttribute("aria-label", `${selected}曲線尚待更多有效快照`);
      return;
    }
    $("chartEmpty").hidden = true;
    const color = state.series === "total" ? TOTAL_COLOR : state.accountColors.get(state.series) || TOTAL_COLOR;
    $("chartLine").setAttribute("stroke", color);
    $("chartHoverDot").setAttribute("stroke", color);
    $("gradientTop").setAttribute("stop-color", color);
    $("gradientBottom").setAttribute("stop-color", color);
    const left = 80, right = 972, top = 25, bottom = 300;
    const minValue = Math.min(...source.map((point) => point.value));
    const maxValue = Math.max(...source.map((point) => point.value));
    const spread = Math.max(maxValue - minValue, Math.abs(maxValue) * .001, state.currency === "usd" ? 100 : .001);
    const yMin = minValue - spread * .12;
    const yMax = maxValue + spread * .12;
    const tMin = source[0].timestamp;
    const tMax = source[source.length - 1].timestamp;
    state.chartPoints = source.map((point, index) => ({
      ...point,
      x: tMax === tMin ? left + (right - left) * index / (source.length - 1) : left + (point.timestamp - tMin) / (tMax - tMin) * (right - left),
      y: bottom - (point.value - yMin) / (yMax - yMin) * (bottom - top),
    }));
    const path = state.chartPoints.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" ");
    $("chartLine").setAttribute("d", path);
    $("chartArea").setAttribute("d", `${path} L${state.chartPoints[state.chartPoints.length - 1].x.toFixed(2)} ${bottom} L${state.chartPoints[0].x.toFixed(2)} ${bottom} Z`);
    const grid = $("chartGrid");
    const labels = $("chartLabels");
    for (let i = 0; i < 5; i += 1) {
      const y = top + (bottom - top) * i / 4;
      const value = yMax - (yMax - yMin) * i / 4;
      grid.appendChild(svgElement("line", { x1: left, x2: right, y1: y, y2: y }));
      labels.appendChild(svgElement("text", { x: 0, y: y + 4 }, axisValue(value)));
    }
    for (let i = 0; i < 4; i += 1) {
      const fraction = i / 3;
      const x = left + (right - left) * fraction;
      const date = new Date(tMin + (tMax - tMin) * fraction);
      const label = dateFormat.format(date);
      labels.appendChild(svgElement("text", { x, y: 336, "text-anchor": i === 0 ? "start" : i === 3 ? "end" : "middle" }, label));
    }
    $("chartRegion").setAttribute("aria-label", `${selected}從${chartDisplayValue(source[0].value)}到${chartDisplayValue(source[source.length - 1].value)}，共${source.length}筆快照`);
  }

  function showHover(event) {
    if (state.chartPoints.length < 2) return;
    const region = $("chartRegion");
    const rect = region.getBoundingClientRect();
    const x = Math.min(972, Math.max(80, (event.clientX - rect.left) / rect.width * 1000));
    const point = state.chartPoints.reduce((best, item) => Math.abs(item.x - x) < Math.abs(best.x - x) ? item : best);
    $("chartCrosshair").setAttribute("x1", point.x);
    $("chartCrosshair").setAttribute("x2", point.x);
    $("chartCrosshair").setAttribute("visibility", "visible");
    $("chartHoverDot").setAttribute("cx", point.x);
    $("chartHoverDot").setAttribute("cy", point.y);
    $("chartHoverDot").setAttribute("visibility", "visible");
    const tooltip = $("chartTooltip");
    tooltip.innerHTML = `<strong>${escapeHtml(chartDisplayValue(point.value))}</strong><span>${escapeHtml(formatDate(point.timestamp))} · 新加坡</span>`;
    tooltip.style.left = `${Math.min(rect.width - 78, Math.max(78, point.x / 1000 * rect.width))}px`;
    tooltip.style.top = `${Math.max(57, point.y / 350 * rect.height - 6)}px`;
    tooltip.hidden = false;
  }

  function hideHover() {
    $("chartCrosshair").setAttribute("visibility", "hidden");
    $("chartHoverDot").setAttribute("visibility", "hidden");
    $("chartTooltip").hidden = true;
  }

  function openManualDialog() {
    const known = state.latest?.manual?.okx2_btc_cash ?? "";
    $("manualBtcCash").value = known === "" ? "" : String(known);
    $("manualError").textContent = "";
    $("manualDialog").showModal();
    $("manualBtcCash").focus();
  }

  async function saveManual(event) {
    event.preventDefault();
    const value = Number($("manualBtcCash").value);
    if (!Number.isFinite(value) || value < 0 || value > 1_000) {
      $("manualError").textContent = "請填寫有效的 BTC 現貨數量。";
      return;
    }
    $("manualSave").disabled = true;
    $("manualError").textContent = "";
    try {
      await getJson("/api/manual/okx2", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ btc_cash: value }) });
      $("manualDialog").close();
      setSync("已保存，重新估值中…");
      setTimeout(refresh, 2_500);
      setTimeout(refresh, 8_000);
    } catch (error) {
      $("manualError").textContent = `更新失敗：${error.message || "請稍後再試"}`;
    } finally {
      $("manualSave").disabled = false;
    }
  }

  document.querySelectorAll("[data-range]").forEach((button) => button.addEventListener("click", () => {
    if (state.range === button.dataset.range) return;
    state.range = button.dataset.range;
    document.querySelectorAll("[data-range]").forEach((item) => {
      const selected = item.dataset.range === state.range;
      item.classList.toggle("selected", selected);
      item.setAttribute("aria-pressed", String(selected));
    });
    refreshHistory();
  }));
  document.querySelectorAll("[data-currency]").forEach((button) => button.addEventListener("click", () => {
    state.currency = button.dataset.currency;
    document.querySelectorAll("[data-currency]").forEach((item) => {
      const selected = item.dataset.currency === state.currency;
      item.classList.toggle("selected", selected);
      item.setAttribute("aria-pressed", String(selected));
    });
    renderChart();
  }));
  $("refreshButton").addEventListener("click", () => refresh(true, true));
  $("chartRegion").addEventListener("pointermove", showHover);
  $("chartRegion").addEventListener("pointerleave", hideHover);
  $("manualCancel").addEventListener("click", () => $("manualDialog").close());
  $("manualForm").addEventListener("submit", saveManual);
  let wakeTimer = null;
  let hiddenAt = 0;
  const wakeRefresh = () => {
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => {
      if(document.hidden)return;
      const suspended = hiddenAt && (Date.now()-hiddenAt>=8000 || Date.now()<hiddenAt);
      hiddenAt=0;
      // A brief focus change is not a failed download. Abandon passive reads
      // left hanging through a real suspension, without doubling manual jobs.
      if(state.busy && !state.collecting && suspended) {
        window.portfolioVault.reconnect?.();state.busy=false;state.refreshSerial+=1;
      }
      refresh(true);
    },200);
  };
  document.addEventListener("visibilitychange", () => { if(document.hidden)hiddenAt=Date.now();else wakeRefresh(); });
  window.addEventListener("pagehide",()=>{hiddenAt=Date.now()});
  window.addEventListener("pageshow", (event) => { if (event.persisted) wakeRefresh(); });
  window.addEventListener("focus", wakeRefresh);
  window.addEventListener("online", wakeRefresh);
  setInterval(() => { if (!document.hidden) refresh(true); }, 15_000);
  setInterval(() => { if (!document.hidden) renderFreshness(); }, 5_000);
  setInterval(() => { if (!document.hidden && state.collecting) renderFreshness(); }, 1_000);
  async function showBackup() {
    try {
      const local = await window.portfolioVault.getLocalSnapshot?.();
      if (local && !state.latest) {
        state.latest = { ...local.latest, quality: "stale", delivery: local.delivery };
        const points = local.history.points;
        state.benchmarkPoints = points;
        state.dayPoints = points.filter(p => Date.now() - Date.parse(p.timestamp) <= 86_400_000);
        state.points = state.dayPoints;
        renderLatest();
        renderTodayPnl();
        window.portfolioRecords?.render(state.latest);
        renderBenchmark();
        if (!state.collecting) setSync(state.busy ? "已顯示暫存 · 正在連線更新" : "已顯示暫存 · 等待重連", true);
      }
    } catch (error) {
      if (!state.busy && !state.latest) renderConnectionError(error?.message || "無法讀取本機快照");
    }
  }
  refresh(true);
  showBackup();
  document.getElementById("accountBoot")?.remove();
})();
