// Token Launch Radar — dashboard rendering. Reads window.RADAR (written by
// main.ts into data.js beside this page) and renders the board, filters and
// the per-protocol detail view. No network, no framework.

(function () {
  var data = window.RADAR;
  if (!data) {
    document.getElementById('metaLine').textContent = 'No radar data found.';
    return;
  }
  var meta = data.meta;
  var rows = data.rows;

  function money(v) {
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(v);
  }
  function moneyFull(v) {
    return '$' + Math.round(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function pct(v) {
    if (v === null || v === undefined) return '—';
    var s = (v > 0 ? '+' : '') + v.toFixed(1) + '%';
    return s;
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  var metaLine = document.getElementById('metaLine');
  metaLine.textContent =
    'Snapshot ' + meta.as_of + ' · ' + meta.protocols + ' protocols tracked · ' +
    meta.watchlist + ' on the watchlist · board of ' + meta.board_rows + ' · model ' +
    meta.model + ' ' + meta.model_version;

  var top = rows[0];
  document.getElementById('headStats').innerHTML =
    '<div><b>' + rows.length + '</b><span>board rows</span></div>' +
    '<div><b>' + meta.watchlist + '</b><span>watchlist covered</span></div>' +
    '<div><b>' + money(top.implied_value_usd) + '</b><span>top implied value</span></div>' +
    '<div><b>' + meta.fit.cv_blend_rmse_dex.toFixed(2) + ' dex</b><span>held-out error (5-fold)</span></div>';

  document.getElementById('methodText').textContent = meta.method;

  var fit = meta.fit;
  document.getElementById('fitStats').innerHTML =
    '<div><dt>Peer curve (Huber robust)</dt><dd>log10 value = ' + fit.intercept.toFixed(3) + ' + ' + fit.slope.toFixed(3) + ' × log10 TVL</dd></div>' +
    '<div><dt>Same curve (plain OLS)</dt><dd>log10 value = ' + fit.ols_intercept.toFixed(3) + ' + ' + fit.ols_slope.toFixed(3) + ' × log10 TVL</dd></div>' +
    '<div><dt>Traded peers fitted</dt><dd>' + fit.traded_protocols + '</dd></div>' +
    '<div><dt>Fit spread</dt><dd>±' + fit.resid_sd_dex.toFixed(2) + ' dex</dd></div>' +
    '<div><dt>Held-out error, full estimator (5-fold)</dt><dd>' + fit.cv_blend_rmse_dex.toFixed(2) + ' dex RMSE · ' + Math.round(fit.cv_blend_within_half_dex * 100) + '% within ±0.5 dex</dd></div>' +
    '<div><dt>Held-out error, Huber curve only (5-fold)</dt><dd>' + fit.cv_rmse_dex.toFixed(2) + ' dex RMSE</dd></div>' +
    '<div><dt>Rank range</dt><dd>bootstrap, ' + fit.bootstrap_reps + ' resamples</dd></div>' +
    '<div><dt>Median peer multiple</dt><dd>' + fit.median_multiple.toFixed(3) + '× TVL</dd></div>';

  var catSel = document.getElementById('cat');
  var chainSel = document.getElementById('chain');
  var cats = [];
  var chains = [];
  rows.forEach(function (r) {
    if (r.category && cats.indexOf(r.category) === -1) cats.push(r.category);
    r.chains.forEach(function (c) {
      if (chains.indexOf(c) === -1) chains.push(c);
    });
  });
  cats.sort();
  chains.sort();
  cats.forEach(function (c) {
    var o = document.createElement('option');
    o.value = c;
    o.textContent = c;
    catSel.appendChild(o);
  });
  chains.forEach(function (c) {
    var o = document.createElement('option');
    o.value = c;
    o.textContent = c;
    chainSel.appendChild(o);
  });

  var qEl = document.getElementById('q');
  var watchEl = document.getElementById('watchOnly');
  var sortEl = document.getElementById('sort');
  var tbody = document.getElementById('rows');
  var countEl = document.getElementById('rowCount');
  var detailEl = document.getElementById('detail');
  var selectedSlug = null;

  function visibleRows() {
    var q = qEl.value.trim().toLowerCase();
    var cat = catSel.value;
    var chain = chainSel.value;
    var watch = watchEl.checked;
    var list = rows.filter(function (r) {
      if (watch && !r.on_watchlist) return false;
      if (cat && r.category !== cat) return false;
      if (chain && r.chains.indexOf(chain) === -1) return false;
      if (q && (r.name.toLowerCase().indexOf(q) === -1 && r.slug.indexOf(q) === -1)) return false;
      return true;
    });
    var sort = sortEl.value;
    list.sort(function (a, b) {
      if (sort === 'tvl') return b.tvl_usd - a.tvl_usd;
      if (sort === 'growth') return (b.change_7d || 0) - (a.change_7d || 0);
      if (sort === 'name') return a.name < b.name ? -1 : 1;
      return a.rank - b.rank;
    });
    return list;
  }

  function renderRows() {
    var list = visibleRows();
    countEl.textContent = list.length + ' of ' + rows.length + ' rows';
    var html = '';
    list.forEach(function (r) {
      var g = r.change_7d === null ? '<span>—</span>' : '<span class="' + (r.change_7d >= 0 ? 'up' : 'down') + '">' + pct(r.change_7d) + '</span>';
      html += '<tr data-slug="' + esc(r.slug) + '"' + (r.slug === selectedSlug ? ' class="sel"' : '') + '>' +
        '<td class="num">' + r.rank + '</td>' +
        '<td><span class="name">' + esc(r.name) + '</span>' +
        (r.on_watchlist ? '<span class="wl">WATCHLIST</span>' : '') +
        '<br><span class="slug">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td>' + esc(r.chains.slice(0, 2).join(', ')) + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num">' + g + '</td>' +
        '<td class="num"><b>' + money(r.implied_value_usd) + '</b></td>' +
        '<td class="band">' + money(r.implied_low_usd) + ' – ' + money(r.implied_high_usd) + '</td>' +
        '<td class="band">#' + r.rank_low + ' – #' + r.rank_high + '</td>' +
        '</tr>';
    });
    tbody.innerHTML = html;
  }

  function showDetail(slug) {
    var r = null;
    for (var i = 0; i < rows.length; i++) if (rows[i].slug === slug) { r = rows[i]; break; }
    if (!r) {
      detailEl.hidden = true;
      document.body.classList.remove('with-detail');
      selectedSlug = null;
      renderRows();
      return;
    }
    selectedSlug = slug;
    document.body.classList.add('with-detail');
    var age = r.age_days === null ? 'not reported' : r.age_days + ' days';
    var steps = r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    detailEl.innerHTML =
      '<button class="close" id="closeDetail" type="button">Close</button>' +
      '<h2>' + esc(r.name) + '</h2>' +
      '<p class="slug">' + esc(r.slug) + ' · rank #' + r.rank +
      (r.on_watchlist ? ' · <span class="badge">ON WATCHLIST</span>' : '') + '</p>' +
      '<div class="big">' + moneyFull(r.implied_value_usd) + '</div>' +
      '<p class="bandline">Implied value band ' + moneyFull(r.implied_low_usd) + ' – ' + moneyFull(r.implied_high_usd) + ' · bootstrap rank range #' + r.rank_low + ' – #' + r.rank_high + '</p>' +
      '<p class="bandline">Farm economics: about $' + r.farm_cost_usd.toFixed(2) + ' gas, about ' + r.farm_time_min + ' minutes over 4 weeks</p>' +
      '<dl>' +
      '<dt>Category</dt><dd>' + esc(r.category || '—') + '</dd>' +
      '<dt>Chains</dt><dd>' + esc(r.chains.join(', ')) + '</dd>' +
      '<dt>TVL</dt><dd>' + moneyFull(r.tvl_usd) + '</dd>' +
      '<dt>7-day growth</dt><dd>' + pct(r.change_7d) + '</dd>' +
      '<dt>Running since</dt><dd>' + age + '</dd>' +
      '<dt>Peer multiple</dt><dd>' + r.peer_multiple.toFixed(3) + '× TVL</dd>' +
      '<dt>Growth factor</dt><dd>×' + r.growth_mult.toFixed(3) + '</dd>' +
      '<dt>Maturity factor</dt><dd>×' + r.maturity_mult.toFixed(3) + '</dd>' +
      '</dl>' +
      '<h3>Farm plan</h3><ol>' + steps + '</ol>' +
      '<p class="note">' + esc(r.farm_econ) + '</p>' +
      '<p class="note">Pre-token by record: this protocol\'s DefiLlama entry carries no token. That is not proof it has none, and no step here promises a token.</p>';
    detailEl.hidden = false;
    document.getElementById('closeDetail').addEventListener('click', function () {
      detailEl.hidden = true;
      document.body.classList.remove('with-detail');
      selectedSlug = null;
      renderRows();
      if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    });
    renderRows();
  }

  tbody.addEventListener('click', function (ev) {
    var tr = ev.target.closest('tr');
    if (tr) showDetail(tr.getAttribute('data-slug'));
  });
  [qEl, catSel, chainSel, watchEl, sortEl].forEach(function (el) {
    el.addEventListener('input', renderRows);
    el.addEventListener('change', renderRows);
  });
  document.querySelectorAll('th[data-sort]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-sort');
      sortEl.value = k === 'tvl' ? 'tvl' : k === 'growth' ? 'growth' : k === 'name' ? 'name' : 'rank';
      renderRows();
    });
  });

  // Deep links for the screenshots: #detail=<slug>, #filter=watchlist, #filter=cat:<name>.
  function applyHash() {
    var h = location.hash.replace(/^#/, '');
    if (!h) return;
    var parts = h.split('=');
    if (parts[0] === 'detail' && parts[1]) showDetail(decodeURIComponent(parts[1]));
    if (parts[0] === 'filter' && parts[1]) {
      var v = decodeURIComponent(parts[1]);
      if (v === 'watchlist') watchEl.checked = true;
      else if (v.indexOf('cat:') === 0) catSel.value = v.slice(4);
    }
  }

  renderRows();
  applyHash();
  renderRows();
})();
