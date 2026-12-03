(() => {
  'use strict';

  // 新北市公車「藍17」、返程（Direction = 1，往五福新村）、金城路口站
  const CONFIG = {
    city: 'NewTaipei',
    routeName: '藍17',
    direction: 1, // 0: 去程(往捷運永寧站), 1: 返程(往五福新村)
    stopName: '金城路口',
    requestTimeoutMs: 12000,
    manualCooldownMs: 3000, // 防止長輩連點兩下浪費訪客次數
    resumeRefreshThresholdMs: 120000, // 離開畫面超過 2 分鐘再回來時自動重查一次
    staleAfterEtaZeroSec: 90, // 本地倒數歸零超過 90 秒提示可能已過站
  };

  const TDX_ENDPOINT =
    `https://tdx.transportdata.tw/api/basic/v2/Bus/EstimatedTimeOfArrival/City/${CONFIG.city}/${encodeURIComponent(CONFIG.routeName)}` +
    `?$filter=${encodeURIComponent(`RouteName/Zh_tw eq '${CONFIG.routeName}' and Direction eq ${CONFIG.direction}`)}&$format=JSON`;

  const dom = {
    card: document.getElementById('status-card'),
    pill: document.getElementById('status-pill'),
    etaDisplay: document.getElementById('eta-display'),
    arrivalClock: document.getElementById('arrival-clock'),
    updateTime: document.getElementById('update-time'),
    refreshBtn: document.getElementById('refresh-btn'),
    refreshLabel: document.getElementById('refresh-label'),
  };

  const state = {
    loading: false,
    cooldownUntil: 0,
    lastFetchedAt: null, // Date timestamp (ms)
    record: null, // 最新解析後的單筆站牌狀態
    tickTimer: null,
  };

  // 工具函式：格式化時間為 HH:MM（24小時制，長輩閱讀最清晰）
  function formatClockHHMM(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    const h = String(date.getHours()).padStart(2, '0');
    const m = String(date.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }

  // 安全設定卡片狀態樣式
  function setCardState(stateClass) {
    dom.card.className = `status-card ${stateClass}`;
  }

  function setPill(text) {
    if (!text) {
      dom.pill.hidden = true;
      dom.pill.textContent = '';
    } else {
      dom.pill.hidden = false;
      dom.pill.textContent = text;
    }
  }

  function setEtaMinutes(minutes) {
    dom.etaDisplay.innerHTML =
      `<span class="eta-number">${minutes}</span><span class="eta-unit">分鐘</span>`;
  }

  function setEtaText(text) {
    dom.etaDisplay.innerHTML = `<span class="eta-text"></span>`;
    dom.etaDisplay.firstElementChild.textContent = text;
  }

  function setButtonLoading(isLoading) {
    state.loading = isLoading;
    dom.refreshBtn.disabled = isLoading;
    dom.refreshBtn.classList.toggle('is-loading', isLoading);
    dom.refreshLabel.textContent = isLoading ? '更新中…' : '重新整理';
  }

  // 更新底部的「上次更新時間」顯示（例如：14:20 更新（剛更新） / 14:20 更新（2 分鐘前））
  function renderUpdateMeta() {
    if (!state.lastFetchedAt) {
      dom.updateTime.textContent = '尚未更新';
      return;
    }
    const fetchedDate = new Date(state.lastFetchedAt);
    const clockStr = formatClockHHMM(fetchedDate);
    const elapsedSec = Math.max(0, Math.floor((Date.now() - state.lastFetchedAt) / 1000));

    let agoText = '剛剛';
    if (elapsedSec >= 60) {
      const mins = Math.floor(elapsedSec / 60);
      agoText = `${mins} 分鐘前`;
    }

    dom.updateTime.textContent = `${clockStr} 更新（${agoText}）`;
  }

  // 從 TDX 回傳陣列中挑出最符合「金城路口、往五福新村」且最快到站的一筆
  function pickTargetStopRecord(list) {
    if (!Array.isArray(list) || list.length === 0) return null;

    // 1. 先嚴格比對完全等於「金城路口」，若無再比對包含「金城路口」
    let matches = list.filter(
      (item) =>
        item &&
        item.Direction === CONFIG.direction &&
        item.StopName &&
        item.StopName.Zh_tw === CONFIG.stopName
    );

    if (matches.length === 0) {
      matches = list.filter(
        (item) =>
          item &&
          item.Direction === CONFIG.direction &&
          item.StopName &&
          typeof item.StopName.Zh_tw === 'string' &&
          item.StopName.Zh_tw.includes(CONFIG.stopName)
      );
    }

    if (matches.length === 0) return null;

    // 2. 若有多條支線資料，優先挑選 StopStatus === 0 且 EstimateTime 最小者
    const active = matches
      .filter((item) => item.StopStatus === 0 && typeof item.EstimateTime === 'number')
      .sort((a, b) => a.EstimateTime - b.EstimateTime);

    if (active.length > 0) return active[0];

    // 3. 否則挑選有 NextBusTime 且最早者
    const scheduled = matches
      .filter((item) => item.NextBusTime)
      .sort((a, b) => new Date(a.NextBusTime).getTime() - new Date(b.NextBusTime).getTime());

    if (scheduled.length > 0) return scheduled[0];

    return matches[0];
  }

  // 依據目前 state.record 與經過秒數，即時繪製主卡內容（本地倒數核心）
  function renderRecord() {
    renderUpdateMeta();

    const rec = state.record;
    if (!rec) return;

    const status = rec.stopStatus;

    if (status === 0 && typeof rec.baseEstimateSec === 'number') {
      const elapsedSec = Math.floor((Date.now() - state.lastFetchedAt) / 1000);
      const remainingSec = rec.baseEstimateSec - elapsedSec;

      // 若本地倒數歸零已超過 90 秒，提醒長輩重整，避免誤判
      if (remainingSec < -CONFIG.staleAfterEtaZeroSec) {
        setCardState('state-inactive');
        setPill('資料已較久');
        setEtaText('可能已過站');
        dom.arrivalClock.textContent = '請點下方「重新整理」查看下班車';
        return;
      }

      const arrivalText = rec.arrivalDate
        ? `預計 ${formatClockHHMM(rec.arrivalDate)} 到站`
        : '';

      if (remainingSec <= 60) {
        setCardState('state-arriving');
        setPill(rec.isLastBus ? '末班車 · 快到了' : '公車快到了');
        setEtaText('進站中');
        dom.arrivalClock.textContent = arrivalText
          ? `${arrivalText}（約 1 分鐘內）`
          : '請準備上車';
        return;
      }

      if (remainingSec <= 120) {
        setCardState('state-arriving');
        setPill(rec.isLastBus ? '末班車 · 即將進站' : '即將進站');
        setEtaMinutes(2);
        dom.arrivalClock.textContent = arrivalText || '約 1～2 分鐘到站';
        return;
      }

      const minutes = Math.ceil(remainingSec / 60);

      if (minutes <= 5) {
        setCardState('state-soon');
        setPill(rec.isLastBus ? '末班車 · 快到了' : '即將到站');
        setEtaMinutes(minutes);
        dom.arrivalClock.textContent = arrivalText;
      } else {
        setCardState('state-plenty');
        setPill(rec.isLastBus ? '末班車' : '行駛中');
        setEtaMinutes(minutes);
        dom.arrivalClock.textContent = arrivalText;
      }
      return;
    }

    // 非正常倒數狀態（StopStatus 1~4）
    setCardState('state-inactive');

    const nextTimeStr = rec.nextBusDate ? formatClockHHMM(rec.nextBusDate) : '';

    switch (status) {
      case 1:
        setPill('尚未發車');
        setEtaText('尚未發車');
        dom.arrivalClock.textContent = nextTimeStr
          ? `下班車預計 ${nextTimeStr} 到站`
          : '目前尚無發車時間';
        break;
      case 2:
        setPill('交通管制');
        setEtaText('暫不停靠');
        dom.arrivalClock.textContent = '因交通管制本站暫不停靠';
        break;
      case 3:
        setPill('今日已收班');
        setEtaText('末班車已過');
        dom.arrivalClock.textContent = '今日往五福新村班次已結束';
        break;
      case 4:
        setPill('暫停服務');
        setEtaText('今日未營運');
        dom.arrivalClock.textContent = '今日無行駛此路線';
        break;
      default:
        setPill('暫無動態');
        setEtaText('暫無資料');
        dom.arrivalClock.textContent = nextTimeStr
          ? `下班車預計 ${nextTimeStr} 到站`
          : '請稍後點下方重新整理';
        break;
    }
  }

  function renderError(title, detail, pillText = '暫時無法查詢') {
    state.record = null;
    setCardState('state-error');
    setPill(pillText);
    setEtaText(title);
    dom.arrivalClock.textContent = detail;
    renderUpdateMeta();
  }

  function startLocalCountdown() {
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
    }
    // 每秒本地倒數一次（完全不發送網路請求，零耗額度）
    state.tickTimer = setInterval(() => {
      if (state.record) {
        renderRecord();
      } else if (state.lastFetchedAt) {
        renderUpdateMeta();
      }
    }, 1000);
  }

  // 解析測試模式參數（僅供開發或家人驗證各畫面狀態用，平常不顯示）
  function getDemoRecordFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const demo = params.get('demo');
    if (!demo) return null;

    const now = Date.now();
    const map = {
      plenty: { StopStatus: 0, EstimateTime: 480, IsLastBus: false }, // 8 分鐘
      soon: { StopStatus: 0, EstimateTime: 240, IsLastBus: false }, // 4 分鐘
      near: { StopStatus: 0, EstimateTime: 100, IsLastBus: false }, // 即將進站
      arriving: { StopStatus: 0, EstimateTime: 40, IsLastBus: false }, // 進站中
      lastbus: { StopStatus: 0, EstimateTime: 300, IsLastBus: true }, // 末班車 5 分鐘
      waiting: {
        StopStatus: 1,
        NextBusTime: new Date(now + 25 * 60000).toISOString(),
      },
      ended: { StopStatus: 3 },
      quota: { __error: '429' },
    };
    return map[demo] || null;
  }

  async function fetchArrivalData({ isManual = false } = {}) {
    if (state.loading) return;

    const now = Date.now();
    if (isManual && now < state.cooldownUntil) {
      return;
    }

    // 開發測試模式（僅網址帶 ?demo=... 時啟用）
    const demoItem = getDemoRecordFromUrl();
    if (demoItem) {
      if (demoItem.__error === '429') {
        renderError(
          '今日查詢已達上限',
          '免費查詢次數已用完，請稍後再試或改用手機行動網路',
          '次數上限'
        );
        return;
      }
      applyParsedItem(demoItem);
      return;
    }

    if (!navigator.onLine) {
      renderError('沒有網路連線', '請確認手機網路已開啟，再點下方重新整理', '離線中');
      return;
    }

    setButtonLoading(true);
    if (!state.record) {
      setCardState('state-loading');
      setPill('');
      setEtaText('查詢中…');
      dom.arrivalClock.textContent = '正在取得即時到站資料';
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);

    try {
      const response = await fetch(TDX_ENDPOINT, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      });

      if (response.status === 429) {
        renderError(
          '今日查詢已達上限',
          '免費查詢次數已用完，請稍後再試或改用手機行動網路',
          '次數上限'
        );
        return;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();
      const target = pickTargetStopRecord(data);

      if (!target) {
        renderError(
          '查無站牌資料',
          '目前無法取得金城路口資料，請稍後點下方重新整理'
        );
        return;
      }

      applyParsedItem(target);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        renderError('連線逾時', '網路回應較慢，請點下方「重新整理」再試一次', '連線逾時');
      } else {
        renderError('無法取得資料', '請確認網路連線後，點下方「重新整理」再試一次');
      }
    } finally {
      clearTimeout(timeoutId);
      state.cooldownUntil = Date.now() + CONFIG.manualCooldownMs;
      setButtonLoading(false);
    }
  }

  function applyParsedItem(item) {
    const fetchedAt = Date.now();
    state.lastFetchedAt = fetchedAt;

    const baseEstimateSec =
      typeof item.EstimateTime === 'number' && Number.isFinite(item.EstimateTime)
        ? Math.max(0, Math.round(item.EstimateTime))
        : null;

    const arrivalDate =
      item.StopStatus === 0 && baseEstimateSec !== null
        ? new Date(fetchedAt + baseEstimateSec * 1000)
        : null;

    const nextBusDate = item.NextBusTime ? new Date(item.NextBusTime) : null;

    state.record = {
      stopStatus: typeof item.StopStatus === 'number' ? item.StopStatus : -1,
      baseEstimateSec,
      arrivalDate,
      nextBusDate:
        nextBusDate && !Number.isNaN(nextBusDate.getTime()) ? nextBusDate : null,
      isLastBus: Boolean(item.IsLastBus),
    };

    renderRecord();
    startLocalCountdown();
  }

  // 事件綁定
  dom.refreshBtn.addEventListener('click', () => {
    fetchArrivalData({ isManual: true });
  });

  // 長輩從桌面重新點開已駐留的 PWA 時，若資料超過 2 分鐘則自動更新一次
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!state.lastFetchedAt) {
      fetchArrivalData();
      return;
    }
    const elapsed = Date.now() - state.lastFetchedAt;
    if (elapsed >= CONFIG.resumeRefreshThresholdMs) {
      fetchArrivalData();
    } else if (state.record) {
      renderRecord();
    }
  });

  // 註冊 Service Worker 以支援 Android PWA「加到主畫面」
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // 本機直接開檔案 (file://) 時略過，不影響正常使用
      });
    });
  }

  // 頁面載入立即查詢一次
  fetchArrivalData();
})();
