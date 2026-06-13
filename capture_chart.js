// tw-stock-chart-capture — 圖表擷取函式 v5（fetch + eval 最小注入版）
// ─────────────────────────────────────────────────────────────────────────────
// 用法（payload 極小，避免一次貼 8KB 把 native-messaging 橋接層塞爆）：
//   1) 把本檔發佈到一個「回 CORS: access-control-allow-origin:*」的 raw 網址
//      （jsDelivr / raw.githubusercontent 都符合；tmpfiles 的 dl 不保證，勿用）。
//   2) 在 Yahoo 技術分析頁，用 javascript_tool 只貼 scripts/inject.js（~150 字元）載入本檔。
//   3) 載入後呼叫（payload 同樣很小）：
//        await window.__cap('台積電 (2330)', '日K',  'daily.png')
//        await window.__cap('台積電 (2330)', '5分K', '5min.png')
//
// 回傳一律是「物件」，永不 throw（throw 的 rejection 若沒乾淨穿過橋接層會變成 4 分逾時 hang）：
//   成功: {status:'ok',  url, kb, drawn, drawnVol, candlePx, line1, line2}
//   失敗: {status:'error', stage, error, drawn?, drawnVol?, candlePx?, line1?, line2?}
//   ——失敗時「不上傳」，但仍盡量帶回 line1/line2（資料層數值），讓摘要照樣能寫。
//
// 變更沿革：
//   v3(06/13) 蠟燭改資料層 canvas 手繪，繞過「SVG→<img>→canvas」整批不上色的坑。
//   v4(06/13) 成交量柱也改手繪（同機制消失）。
//   v5(06/13) ① 改 fetch+eval 最小注入（縮小單次 javascript_tool payload，緩解大 payload 卡死）。
//             ② 全程 try/catch、錯誤改「回傳」不 throw；getImageData 用 try/catch 包，
//                canvas 被 SVG 污染(taint)時回 {stage:'getImageData-taint'} 而非 hang。
//             ③ 繪圖邏輯與 v4 完全相同（量柱仍待實機目視驗證）。
window.__cap = async function (stockName, label, fname) {
  // 統一錯誤出口：帶回目前已算出的 line1/line2，方便就算沒圖也能寫摘要
  let line1 = null, line2 = null, drawn = 0, drawnVol = 0, candlePx = null;
  const err = (stage, e) => ({ status: 'error', stage, error: String(e && e.message || e), drawn, drawnVol, candlePx, line1, line2 });
  try {
    // ── 1. 數值一律取自 Highcharts 資料層（DOM hover 列有十字游標黏性，不可信） ──
    const ch = Highcharts.charts
      .filter(c => c && c.series.some(s => s.type === 'candlestick' && s.points && s.points.length))
      .pop();
    if (!ch) return err('find-chart', 'no candlestick chart on page');
    const cs = ch.series.find(s => s.type === 'candlestick');
    const pts = cs.points, p = pts[pts.length - 1], prev = pts[pts.length - 2];
    const d = new Date(p.x), pad = n => String(n).padStart(2, '0');
    const isIntra = label.includes('5分') || label.includes('分');
    const ds = d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) +
      (isIntra ? ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) : '');
    const vol = ch.series.find(s => s.name && s.name.includes('VOLUME'));
    const v = vol && vol.points.length ? vol.points[vol.points.length - 1].y : null;
    const chg = prev ? Math.round((p.close - prev.close) * 100) / 100 : null;
    const fmt = n => n == null ? '-' : (Math.round(n * 100) / 100).toLocaleString();
    line1 = ds + '   開' + fmt(p.open) + '   高' + fmt(p.high) + '   低' + fmt(p.low) +
      '   收' + fmt(p.close) + '   量(張)' + fmt(v) + '   漲跌' + (chg > 0 ? '+' : '') + fmt(chg);
    const mas = ['MA5', 'MA10', 'MA20', 'MA60', 'MA120', 'MA240'].map(m => {
      const s = ch.series.find(x => x.name && x.name.endsWith('-' + m));
      if (!s) return null;
      let y = null;
      if (s.points && s.points.length) y = s.points[s.points.length - 1].y;
      else if (s.yData && s.yData.length) y = s.yData[s.yData.length - 1];
      return y == null ? null : m + ' ' + fmt(y);
    }).filter(Boolean);
    line2 = mas.join('   ');

    // ── 2. 複製 SVG；移除動態殘影 + 蠟燭群組 + 量柱群組（皆改手繪） ──
    const svg = document.querySelector('svg.highcharts-root');
    if (!svg) return err('find-svg', 'svg.highcharts-root not found');
    const clone = svg.cloneNode(true);
    clone.querySelectorAll('.highcharts-crosshair,.highcharts-tooltip,.highcharts-tracker,.highcharts-halo')
      .forEach(e => e.remove());
    clone.querySelectorAll('.highcharts-candlestick-series,.highcharts-column-series').forEach(e => e.remove());

    // ── 3. SVG → <img>（MA線/量能均線/座標/格線正常光柵化） ──
    const ser = new XMLSerializer().serializeToString(clone);
    const u = URL.createObjectURL(new Blob([ser], { type: 'image/svg+xml;charset=utf-8' }));
    const img = new Image();
    try {
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('svg load fail')); img.src = u; });
    } catch (e) { URL.revokeObjectURL(u); return err('svg-load', e); }

    // ── 4. 畫到 canvas：頁首兩行 + SVG 底圖 ──
    const scale = 1.5, headerH = 72;
    const c = document.createElement('canvas');
    c.width = Math.round(svg.clientWidth * scale);
    c.height = Math.round(svg.clientHeight * scale) + headerH;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#111'; ctx.font = 'bold 22px sans-serif';
    ctx.fillText(stockName + ' ' + label + '   ' + line1, 14, 30);
    ctx.fillStyle = '#444'; ctx.font = '17px sans-serif';
    ctx.fillText(line2, 14, 58);
    ctx.drawImage(img, 0, headerH, c.width, c.height - headerH);
    URL.revokeObjectURL(u);

    // ── 共用：座標映射 + 顏色 ──
    const UP = '#d94c58', DN = '#32a677', FLAT = '#666';
    const plotLeft = ch.plotLeft;
    let bw = 4;
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].plotX != null && pts[i - 1].plotX != null) {
        bw = Math.max(2, Math.abs(pts[i].plotX - pts[i - 1].plotX) * 0.6); break;
      }
    }
    const dirByX = {};
    pts.forEach(pt => { if (pt.open != null) dirByX[pt.x] = pt.close > pt.open ? UP : (pt.close < pt.open ? DN : FLAT); });

    // ── 5a. 手繪成交量柱 ──
    if (vol && vol.yAxis && vol.points && vol.points.length) {
      const vY = vol.yAxis;
      const y0 = vY.toPixels(0) * scale + headerH;
      vol.points.forEach(vp => {
        if (vp.y == null || vp.plotX == null) return;
        const xc = (plotLeft + vp.plotX) * scale;
        const yTop = vY.toPixels(vp.y) * scale + headerH;
        const col = dirByX[vp.x] || FLAT;
        ctx.fillStyle = col;
        const top = Math.min(y0, yTop), h = Math.max(1, Math.abs(y0 - yTop)), w = bw * scale;
        ctx.fillRect(xc - w / 2, top, w, h);
        drawnVol++;
      });
    }

    // ── 5b. 手繪蠟燭 ──
    const yA = cs.yAxis;
    pts.forEach(pt => {
      if (pt.open == null || pt.plotX == null) return;
      const xc = (plotLeft + pt.plotX) * scale;
      const yO = yA.toPixels(pt.open) * scale + headerH;
      const yC = yA.toPixels(pt.close) * scale + headerH;
      const yH = yA.toPixels(pt.high) * scale + headerH;
      const yL = yA.toPixels(pt.low) * scale + headerH;
      const col = pt.close > pt.open ? UP : (pt.close < pt.open ? DN : FLAT);
      ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = Math.max(1, scale);
      ctx.beginPath(); ctx.moveTo(xc, yH); ctx.lineTo(xc, yL); ctx.stroke();
      const top = Math.min(yO, yC), h = Math.max(1, Math.abs(yC - yO)), w = bw * scale;
      ctx.fillRect(xc - w / 2, top, w, h);
      drawn++;
    });
    if (drawn === 0) return err('draw-candles', 'no drawable candle points (drawn=0)');

    // ── 6. 自檢：getImageData 用 try/catch 包；canvas 被 SVG 污染會丟 SecurityError ──
    let id;
    try {
      id = ctx.getImageData(0, headerH, c.width, Math.round(c.height * 0.55)).data;
    } catch (e) {
      // taint：通常是序列化的 SVG 帶了外部字型/圖。回報而非 hang；可視情況放寬自檢或改傳遞 inline 字型。
      return err('getImageData-taint', e);
    }
    const near = (r, g, b, t, tol) => Math.abs(r - t[0]) <= tol && Math.abs(g - t[1]) <= tol && Math.abs(b - t[2]) <= tol;
    candlePx = 0;
    for (let i = 0; i < id.length; i += 16) {
      const r = id[i], g = id[i + 1], b = id[i + 2];
      if (near(r, g, b, [217, 76, 88], 30) || near(r, g, b, [50, 166, 119], 30)) candlePx++;
    }
    if (candlePx < 200) return err('selfcheck', 'candlePx<200 (candlePx=' + candlePx + ', drawn=' + drawn + ')');

    // ── 7. 上傳暫存空間（僅限未登入的公開圖表畫面） ──
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    const fd = new FormData(); fd.append('file', blob, fname);
    let j;
    try {
      const resp = await fetch('https://tmpfiles.org/api/v1/upload', { method: 'POST', body: fd });
      j = await resp.json();
    } catch (e) { return err('upload', e); }
    return { status: 'ok', url: j && j.data && j.data.url, kb: Math.round(blob.size / 1024), drawn, drawnVol, candlePx, line1, line2 };
  } catch (e) {
    return err('unexpected', e);
  }
};
'capture function loaded (v5)';
