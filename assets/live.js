// 上金所实时行情：轮询 Cloudflare Worker，每 15 秒刷新卡片与今日分时图。
// 数据来自上海黄金交易所分钟行情；Worker 负责跨域与 15 秒缓存。
(function () {
  var api = document.body.getAttribute('data-live-api');
  if (!api || !window.fetch) return;
  var statusEl = document.getElementById('live-status');
  var badge = document.getElementById('live-dot');
  var charts = {};

  function fmtClock(value) {
    var d = value ? new Date(value) : new Date();
    if (isNaN(d.getTime())) d = new Date();
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
      }).format(d);
    } catch (e) {
      return d.toTimeString().slice(0, 8);
    }
  }

  function fmtPrice(value) {
    return Number(value).toFixed(2) + ' 元/克';
  }

  function setCard(item) {
    var card = document.querySelector('[data-live-key="' + item.key + '"]');
    if (!card) return;
    var price = card.querySelector('[data-live-price]');
    var caption = card.querySelector('[data-live-caption]');
    if (price && item.price != null) price.textContent = fmtPrice(item.price);
    if (caption) {
      var text = (item.live ? '实时 ' : '最近 ') + (item.time || '');
      if (item.high != null && item.low != null) {
        text += ' · 高 ' + Number(item.high).toFixed(2) + ' 低 ' + Number(item.low).toFixed(2);
      }
      caption.textContent = text;
    }
  }

  function cssColor(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function renderChart(key, series) {
    var el = document.getElementById('chart-live-' + key);
    if (!el || typeof echarts === 'undefined' || !series || !series.times) return;
    var chart = charts[key];
    if (!chart) {
      chart = echarts.init(el, null, { renderer: 'svg' });
      charts[key] = chart;
      window.addEventListener('resize', function () { chart.resize(); });
    }
    var times = series.times;
    var values = series.values || [];
    var accent = cssColor('--accent');
    var muted = cssColor('--muted');
    var rule = cssColor('--rule');
    chart.setOption({
      animation: false,
      tooltip: {
        trigger: 'axis',
        valueFormatter: function (v) {
          return v == null ? '—' : Number(v).toFixed(2) + ' 元/克';
        }
      },
      grid: { left: 58, right: 18, top: 16, bottom: 34 },
      xAxis: {
        type: 'category',
        data: times,
        boundaryGap: false,
        axisLabel: { color: muted, interval: Math.max(1, Math.floor(times.length / 8)) },
        axisLine: { lineStyle: { color: rule } }
      },
      yAxis: {
        type: 'value',
        scale: true,
        axisLabel: {
          color: muted,
          formatter: function (v) { return Number(v).toFixed(2); }
        },
        splitLine: { lineStyle: { color: rule } }
      },
      series: [{
        name: key === 'gold' ? 'Au99.99' : 'Ag(T+D)',
        type: 'line',
        data: values,
        showSymbol: false,
        connectNulls: true,
        lineStyle: { width: 2, color: accent },
        areaStyle: { color: 'rgba(117,80,25,0.08)' }
      }]
    });
  }

  function poll() {
    fetch(api + (api.indexOf('?') >= 0 ? '&' : '?') + '_=' + Date.now(), { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (payload) {
        if (!payload || !payload.ok || !payload.market) throw new Error('bad payload');
        var trading = false;
        payload.market.forEach(function (item) {
          if (item.live) trading = true;
          setCard(item);
          renderChart(item.key, item.series);
        });
        if (statusEl) {
          statusEl.textContent = '实时行情 · 更新于 ' + fmtClock(payload.updated_at) + '（北京时间）';
        }
        if (badge) {
          badge.textContent = trading ? '交易中' : '休市';
          badge.classList.remove('offline');
        }
      })
      .catch(function () {
        if (statusEl) statusEl.textContent = '实时行情暂时获取失败，显示的是最近一次收盘数据。';
        if (badge) {
          badge.textContent = '实时中断';
          badge.classList.add('offline');
        }
      });
  }

  poll();
  setInterval(poll, 15000);
})();
