(() => {
  // A self-contained Canvas 2D renderer with mouse parallax. It intentionally mirrors the
  // MemoryConstellations interaction model while using Lianxin's own records.
  let data = window.LIANXIN_MEMORY_DATA || {};
  if (window.qt && window.QWebChannel) {
    new QWebChannel(qt.webChannelTransport, channel => {
      window.lianxinBridge = channel.objects.lianxinBridge;
    });
  }

  const bg = document.getElementById('bg');
  const map = document.getElementById('map');
  const bx = bg.getContext('2d');
  const ctx = map.getContext('2d');
  let W = 0, H = 0, dpr = 1, time = 0;
  let backgroundReady = false;
  let animationActive = true, lastInteractionAt = performance.now();
  let mx = 0, my = 0, zoom = 1, panX = 0, panY = 0;
  let dragging = false, moved = false, lastX = 0, lastY = 0;
  let level = 'universe', activeGalaxy = null, selected = null, hover = null;
  let hitPoints = [], hitPointsDirty = true;
  let showEventDetails = true, hoverStartedAt = 0;
  let motionEnabled = true, starParallaxEnabled = true, bridgesEnabled = true, fontSize = 12;
  let showAllText = true, coreOrbit = false, orbitPhase = 0;
  let searchQuery = '', timeFrom = '', timeTo = '', filterRevision = 0, replayTimer = null;
  let visibleGalaxies;
  const layoutCache = new Map();
  const galaxyItemsCache = new Map();
  let entityCache = null, factCache = null;
  const nebulaCache = new Map();
  const starSpriteCache = new Map();
  const stars = Array.from({ length: 520 }, (_, i) => ({
    x: (i * 0.61803398875) % 1, y: (i * 0.38196601125) % 1,
    r: .2 + (i % 9) * .13, phase: i * .73, alpha: .08 + (i % 7) * .035
  }));
  const core = data.core || { user: '主人', assistant: '莲心' };
  // Legacy 人物星系 is intentionally presented as the clearer 社交星系 in Lianxin.
  const GALAXIES = [
    { id: 'hobbies', name: '爱好星系', color: '#ff91c8', match: ['interest', 'preference', 'hobby', 'preferences', '爱好', '偏好'] },
    { id: 'contribution', name: '贡献星系', color: '#f5e4a9', match: ['contribution', 'project', 'work', 'achievement', '贡献', '项目'] },
    { id: 'places', name: '地点星系', color: '#4f9dff', match: ['place', 'location', '地点'] },
    { id: 'social', name: '社交星系', color: '#d5ae72', match: ['person', 'people', 'organization', 'social', '人物', '社交'] },
    { id: 'events', name: '事件星系', color: '#71e19a', match: ['event', 'events', 'episode', '经历', '事件'] },
    { id: 'persona', name: '人格星系', color: '#b98cff', match: ['profile', 'behavior', 'behaviors', 'persona', '人格', '行为'] }
  ];
  visibleGalaxies = new Set(GALAXIES.map(g => g.id));
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const arr = value => { try { return typeof value === 'string' ? JSON.parse(value || '[]') : (value || []); } catch (_) { return []; } };
  const typeOf = item => String(item.entity_type || item.category || '').toLowerCase();
  const keyOf = item => `${item.kind || 'entity'}:${item.id}`;
  const galaxyFor = item => {
    const type = typeOf(item);
    return GALAXIES.find(g => g.match.some(token => type.includes(token))) || GALAXIES[1];
  };
  const entities = () => entityCache || (entityCache = (data.entities || []).map(item => ({ ...item, kind: 'entity', label: item.name || '未命名实体' })));
  const facts = () => factCache || (factCache = (data.facts || []).map(item => ({ ...item, kind: 'fact', label: item.label || item.content || '未命名记忆' })));
  function galaxyItems(galaxy) {
    const cacheKey = `${galaxy.id}:${filterRevision}`;
    if (galaxyItemsCache.has(cacheKey)) return galaxyItemsCache.get(cacheKey);
    const items = [...entities(), ...facts()].filter(item => galaxyFor(item).id === galaxy.id && matchesFilter(item));
    if (galaxy.id === 'events') {
      items.push(...(data.episodes || []).filter(matchesFilter).map(item => ({ ...item, kind: 'episode', label: item.title || '未命名经历', entity_type: 'event' })));
    }
    if (galaxy.id === 'contribution') {
      items.push(...(data.sagas || []).filter(matchesFilter).map(item => ({ ...item, kind: 'saga', label: item.title || '未命名故事', entity_type: 'project' })));
    }
    galaxyItemsCache.set(cacheKey, items);
    return items;
  }
  function itemDate(item) { return String(item?.occurred_at || item?.created_at || item?.updated_at || '').slice(0, 10); }
  function matchesFilter(item) { const haystack = JSON.stringify(item || {}).toLowerCase(); if (searchQuery && !haystack.includes(searchQuery)) return false; const date = itemDate(item); if (timeFrom && (!date || date < timeFrom)) return false; if (timeTo && (!date || date > timeTo)) return false; return true; }
  function invalidateFilters() { filterRevision++; layoutCache.clear(); galaxyItemsCache.clear(); markInteraction(); }
  function isGalaxyVisible(galaxy) { return visibleGalaxies.has(galaxy.id); }
  function sourceIds(item) { return data.source_ids?.[keyOf(item)] || data.source_ids?.[String(item.id)] || []; }
  function relatedItems(item) {
    const ids = new Set(arr(item.entity_ids).map(Number));
    const factIds = new Set(arr(item.source_fact_ids).map(Number));
    if (item.kind === 'saga') {
      for (const episodeId of arr(item.episode_ids)) {
        const episode = (data.episodes || []).find(row => Number(row.id) === Number(episodeId));
        if (episode) arr(episode.entity_ids).forEach(id => ids.add(Number(id)));
      }
    }
    const rows = entities().filter(row => ids.has(Number(row.id)));
    rows.push(...facts().filter(row => factIds.has(Number(row.id))));
    if (item.kind === 'entity') {
      rows.push(...(data.episodes || []).filter(row => arr(row.entity_ids).map(Number).includes(Number(item.id))).map(row => ({ ...row, kind: 'episode', label: row.title || '未命名经历', entity_type: 'event' })));
    }
    return rows.filter(row => keyOf(row) !== keyOf(item)).slice(0, 80);
  }
  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2); W = innerWidth; H = innerHeight;
    [bg, map].forEach(canvas => { canvas.width = W * dpr; canvas.height = H * dpr; canvas.style.width = `${W}px`; canvas.style.height = `${H}px`; });
    bx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); backgroundReady = false; nebulaCache.clear(); starSpriteCache.clear(); layoutCache.clear(); galaxyItemsCache.clear();
  }
  const rgba = (hex, alpha) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${n >> 8 & 255},${n & 255},${alpha})`; };
  function drawBackground() {
    bx.clearRect(0, 0, W, H); bx.fillStyle = '#020410'; bx.fillRect(0, 0, W, H);
    const gradient = bx.createRadialGradient(W * .5, H * .44, 0, W * .5, H * .44, Math.max(W, H) * .78);
    gradient.addColorStop(0, '#141d4a'); gradient.addColorStop(1, '#020410'); bx.fillStyle = gradient; bx.fillRect(0, 0, W, H);
    for (const [x, y, hue] of [[.18, .23, 235], [.78, .62, 280], [.47, .86, 205]]) {
      const neb = bx.createRadialGradient(W * x + mx * 35, H * y + my * 24, 0, W * x + mx * 35, H * y + my * 24, Math.max(W, H) * .36);
      neb.addColorStop(0, `hsla(${hue},65%,55%,.12)`); neb.addColorStop(1, 'transparent'); bx.fillStyle = neb; bx.fillRect(0, 0, W, H);
    }
    for (const star of stars) { bx.beginPath(); bx.arc(star.x * W + mx * 9, star.y * H + my * 7, star.r, 0, Math.PI * 2); bx.fillStyle = `rgba(210,225,255,${star.alpha * (motionEnabled ? (.65 + .35 * Math.sin(time * .8 + star.phase)) : .8)})`; bx.fill(); }
  }
  function prerenderNebula(galaxy) {
    const canvas = document.createElement('canvas'); const size = Math.ceil(Math.min(W, H) * .4); canvas.width = canvas.height = size;
    const neb = canvas.getContext('2d'), radius = size * .5;
    let seed = galaxy.id.split('').reduce((sum, char) => sum + char.charCodeAt(0), 17);
    const random = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
    for (let i = 0; i < 12; i++) { const x = radius + (random() - .5) * radius, y = radius + (random() - .5) * radius, br = radius * (.22 + random() * .34); const glow = neb.createRadialGradient(x, y, 0, x, y, br); glow.addColorStop(0, rgba(galaxy.color, .18)); glow.addColorStop(1, 'transparent'); neb.fillStyle = glow; neb.beginPath(); neb.arc(x, y, br, 0, Math.PI * 2); neb.fill(); }
    nebulaCache.set(galaxy.id, canvas);
  }
  const world = (x, y, depth = 1) => ({ x: W / 2 + (x - W / 2) * zoom + panX * depth, y: H / 2 + (y - H / 2) * zoom + panY * depth });
  function nebula(galaxy, x, y, radius) { if (!nebulaCache.has(galaxy.id)) prerenderNebula(galaxy); const image = nebulaCache.get(galaxy.id); ctx.globalAlpha = .8; ctx.drawImage(image, x - image.width * .5 + mx * 22, y - image.height * .5 + my * 16, image.width, image.height); ctx.globalAlpha = 1; ctx.strokeStyle = rgba(galaxy.color, .22); ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(x, y, radius * (1 + .025 * Math.sin(time * .5)), 0, Math.PI * 2); ctx.stroke(); }
  function galaxyLayout() { const key = `galaxies:${W}:${H}:${data.entities?.length || 0}:${data.facts?.length || 0}:${data.episodes?.length || 0}`; if (layoutCache.has(key)) return layoutCache.get(key); const centerX = W / 2, centerY = H / 2, radius = Math.min(W, H) * .29; const result = GALAXIES.map((galaxy, index) => { const angle = index * Math.PI * 2 / GALAXIES.length - .5; return { galaxy, x: centerX + Math.cos(angle) * radius * (W > H ? 1.28 : .92), y: centerY + Math.sin(angle) * radius, radius: Math.min(W, H) * .105 + Math.sqrt(galaxyItems(galaxy).length + 1) * 4 }; }); layoutCache.set(key, result); return result; }
  function itemLayout(galaxy) { const key = `items:${galaxy.id}:${W}:${H}:${galaxyItems(galaxy).length}`; if (layoutCache.has(key)) return layoutCache.get(key); const list = galaxyItems(galaxy), centerX = W / 2, centerY = H / 2, radius = Math.min(W, H) * .37; const result = list.map((item, index) => { const angle = index * 2.399 + Math.sin(index * 5) * .1, distance = radius * Math.sqrt((index + .5) / Math.max(1, list.length)); return { item, x: centerX + Math.cos(angle) * distance, y: centerY + Math.sin(angle) * distance, radius: 7 + Math.min(11, Math.sqrt(Number(item.mention_count) || 1)), depth: .94 }; }); layoutCache.set(key, result); return result; }
  function detailLayout(item) { const rows = item.kind === 'core' ? GALAXIES.flatMap(galaxyItems).filter(row => row.kind !== 'core').slice(0, 120) : relatedItems(item), centerX = W / 2, centerY = H / 2; return [{ item, x: centerX, y: centerY, radius: 19, depth: 1 }, ...rows.map((row, index) => { const angle = index * 2.399, distance = Math.min(W, H) * (.18 + .15 * Math.sqrt((index + 1) / Math.max(1, rows.length))); return { item: row, x: centerX + Math.cos(angle) * distance, y: centerY + Math.sin(angle) * distance, radius: 7 + Math.min(8, Math.sqrt(Number(row.mention_count) || 1)), depth: .95 }; })]; }
  function starSprite(color, radius) { const bucket = Math.max(2, Math.round(radius / 2) * 2), key = `${color}:${bucket}`; if (starSpriteCache.has(key)) return starSpriteCache.get(key); const extent = bucket * 5, canvas = document.createElement('canvas'); canvas.width = canvas.height = Math.ceil(extent * 2); const sprite = canvas.getContext('2d'), center = canvas.width / 2, glow = sprite.createRadialGradient(center, center, 0, center, center, extent); glow.addColorStop(0, rgba(color, .46)); glow.addColorStop(1, 'transparent'); sprite.fillStyle = glow; sprite.fillRect(0, 0, canvas.width, canvas.height); sprite.fillStyle = color; sprite.beginPath(); sprite.arc(center, center, bucket, 0, Math.PI * 2); sprite.fill(); starSpriteCache.set(key, canvas); return canvas; }
  function star(x, y, radius, color, alpha = 1, hot = false, pulse = 0) { const boost = hot ? 1 + Math.max(0, pulse) * .16 : 1, drawRadius = radius * boost; if (!hot && drawRadius < 4) { ctx.globalAlpha = alpha; ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, Math.max(.8, drawRadius), 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1; return; } if (!hot) { const sprite = starSprite(color, radius), size = sprite.width; ctx.globalAlpha = alpha; ctx.drawImage(sprite, x - size / 2, y - size / 2); ctx.globalAlpha = 1; return; } const glowRadius = radius * (4 + Math.max(0, pulse) * 2), glow = ctx.createRadialGradient(x, y, 0, x, y, glowRadius); glow.addColorStop(0, rgba(color, (.4 + .16 * Math.max(0, pulse)) * alpha)); glow.addColorStop(1, 'transparent'); ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(x, y, glowRadius, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = alpha; ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, drawRadius, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1; ctx.strokeStyle = rgba(color, .8); ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(x, y, radius * (2.3 + .35 * Math.max(0, pulse)), 0, Math.PI * 2); ctx.stroke(); }
  function pulseFor(item) { const seed = String(item?.id ?? item?.name ?? '').split('').reduce((sum, char) => sum + char.charCodeAt(0), 11); const frequency = 2.2 + (seed % 17) / 8; return .5 + .5 * Math.sin(time * frequency + seed * .37); }
  function breathingAlpha(item) { return motionEnabled ? .72 + .28 * pulseFor(item) : .86; }
  function isEventItem(item) { return item?.kind === 'episode' || item?.kind === 'saga' || ['event', 'events', 'episode', '事件'].some(token => typeOf(item).includes(token)); }
  function drawLabel(item, x, y, radius, align = 'left') { if ((!showAllText && hover?.item !== item) || (!showEventDetails && isEventItem(item))) return; ctx.fillStyle = 'rgba(225,235,255,.86)'; ctx.font = `${fontSize}px Microsoft YaHei`; ctx.textAlign = align; ctx.fillText(item.label, x + (align === 'left' ? 14 : 0), y + (align === 'center' ? radius + 17 : 4)); }
  function animatedPosition(point, orbit = false) { let x = point.x, y = point.y; if (orbit && coreOrbit && point.item?.kind !== 'core') { const dx = x - W / 2, dy = y - H / 2, angle = orbitPhase; x = W / 2 + dx * Math.cos(angle) - dy * Math.sin(angle); y = H / 2 + dx * Math.sin(angle) + dy * Math.cos(angle); } const parallax = starParallaxEnabled ? point.depth * 10 : 0; return world(x + mx * parallax, y + my * parallax, point.depth); }
  function drawCore() { if (level !== 'universe') return; const position = world(W / 2, H / 2), x = position.x + mx * 25, y = position.y + my * 18; ctx.strokeStyle = 'rgba(190,220,255,.3)'; ctx.beginPath(); ctx.moveTo(x - 48, y); ctx.lineTo(x + 48, y); ctx.stroke(); star(x - 48, y, 10, '#ffd58a', 1, hover?.type === 'core' && hover.side === 'user'); star(x + 48, y, 9, '#b98cff', 1, hover?.type === 'core' && hover.side === 'ai'); ctx.textAlign = 'center'; ctx.font = '12px Microsoft YaHei'; ctx.fillStyle = '#ffe0aa'; ctx.fillText(core.user, x - 48, y + 30); ctx.fillStyle = '#d9c4ff'; ctx.fillText(core.assistant, x + 48, y + 30); }
  function drawBridges(points) { if (!bridgesEnabled) return; const byId = Object.fromEntries(points.map(point => [point.item.id, point])); for (const episode of data.episodes || []) { const ids = arr(episode.entity_ids).map(Number).filter(id => byId[id]); for (let i = 1; i < ids.length; i++) { const a = byId[ids[i - 1]], b = byId[ids[i]], pa = world(a.x, a.y, .9), pb = world(b.x, b.y, .9); ctx.save(); ctx.setLineDash([3, 8]); ctx.lineDashOffset = motionEnabled ? -time * 28 : 0; ctx.strokeStyle = 'rgba(140,190,255,.28)'; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke(); ctx.restore(); } } }
  function markInteraction() { lastInteractionAt = performance.now(); hitPointsDirty = true; }
  function onScreen(x, y, margin = 80) { return x >= -margin && x <= W + margin && y >= -margin && y <= H + margin; }
  let lastFrameAt = 0;
  function draw(frameAt = 0) {
    const idle = frameAt - lastInteractionAt > 3000, frameInterval = idle ? 50 : 16;
    if (!animationActive || document.hidden || frameAt - lastFrameAt < frameInterval) { requestAnimationFrame(draw); return; }
    lastFrameAt = frameAt;
    const rebuildHitPoints = hitPointsDirty || (coreOrbit && motionEnabled);
    if (!backgroundReady) { drawBackground(); backgroundReady = true; } ctx.clearRect(0, 0, W, H); drawCore(); if (rebuildHitPoints) hitPoints = [];
    if (level === 'universe') {
      for (const point of galaxyLayout()) { if (!isGalaxyVisible(point.galaxy)) continue; const position = world(point.x, point.y, .55); if (!onScreen(position.x, position.y, point.radius * 2)) continue; nebula(point.galaxy, position.x, position.y, point.radius); star(position.x, position.y, 15, point.galaxy.color, .9, hover?.galaxy === point.galaxy, motionEnabled ? .5 + .5 * Math.sin(time * 2) : 0); if (showAllText || hover?.galaxy === point.galaxy) { ctx.fillStyle = rgba(point.galaxy.color, .9); ctx.font = `${fontSize + 1}px Microsoft YaHei`; ctx.textAlign = 'center'; ctx.fillText(point.galaxy.name, position.x, position.y + point.radius + 19); ctx.fillStyle = 'rgba(190,205,245,.65)'; ctx.font = `${Math.max(10, fontSize - 1)}px Microsoft YaHei`; ctx.fillText(`${galaxyItems(point.galaxy).length} 星座`, position.x, position.y + point.radius + 36); } if (rebuildHitPoints) hitPoints.push({ type: 'galaxy', galaxy: point.galaxy, x: position.x, y: position.y, radius: point.radius }); }
    } else if (level === 'galaxy') {
      const galaxy = activeGalaxy || GALAXIES[0], points = itemLayout(galaxy); drawBridges(points);
      points.forEach(point => { if (!isGalaxyVisible(galaxyFor(point.item))) return; const position = animatedPosition(point); if (!onScreen(position.x, position.y, point.radius * 5)) return; const pulse = motionEnabled ? pulseFor(point.item) : 0, wave = hover?.item === point.item && motionEnabled ? { x: Math.sin(time * 2.1) * pulse * 2, y: Math.cos(time * 2.7) * pulse * 2 } : { x: 0, y: 0 }, color = point.item.kind === 'core' ? (point.item.side === 'ai' ? '#b98cff' : '#ffd58a') : galaxy.color; star(position.x + wave.x, position.y + wave.y, point.radius, color, breathingAlpha(point.item), hover?.item === point.item, pulse); drawLabel(point.item, position.x + wave.x, position.y + wave.y, point.radius, 'left'); if (rebuildHitPoints) hitPoints.push({ type: 'item', item: point.item, x: position.x + wave.x, y: position.y + wave.y, radius: point.radius * 2.5 }); });
    } else {
      const points = selected ? (level === 'constellation' ? detailLayout(selected) : [{ item: selected, x: W / 2, y: H / 2, radius: 25, depth: 1 }]) : [];
      if (points.length) { const center = points[0], centerPosition = animatedPosition(center); points.slice(1).forEach(point => { const position = animatedPosition(point, selected?.kind === 'core'); if (!onScreen(position.x, position.y)) return; ctx.strokeStyle = 'rgba(140,190,255,.28)'; ctx.setLineDash([2, 7]); ctx.lineDashOffset = motionEnabled ? -time * 24 : 0; ctx.beginPath(); ctx.moveTo(centerPosition.x, centerPosition.y); ctx.lineTo(position.x, position.y); ctx.stroke(); ctx.setLineDash([]); }); points.forEach(point => { if (!isGalaxyVisible(galaxyFor(point.item))) return; const position = animatedPosition(point, selected?.kind === 'core'); if (!onScreen(position.x, position.y, point.radius * 5)) return; const pulse = motionEnabled ? pulseFor(point.item) : 0, wave = hover?.item === point.item && motionEnabled ? { x: Math.sin(time * 2.1) * pulse * 2, y: Math.cos(time * 2.7) * pulse * 2 } : { x: 0, y: 0 }, galaxy = galaxyFor(point.item); star(position.x + wave.x, position.y + wave.y, point.radius, galaxy.color, breathingAlpha(point.item), hover?.item === point.item || point === center, pulse); drawLabel(point.item, position.x + wave.x, position.y + wave.y, point.radius, 'center'); if (rebuildHitPoints) hitPoints.push({ type: 'item', item: point.item, x: position.x + wave.x, y: position.y + wave.y, radius: point.radius * 2.5 }); }); }
    }
    if (rebuildHitPoints) hitPointsDirty = false; requestAnimationFrame(draw); time += idle ? .025 : .015; if (coreOrbit && motionEnabled) orbitPhase += idle ? .003 : .0018;
  }
  function hit(x, y) { for (let i = hitPoints.length - 1; i >= 0; i--) { const point = hitPoints[i]; if (Math.hypot(x - point.x, y - point.y) < point.radius) return point; } const center = world(W / 2, H / 2); if (Math.hypot(x - center.x, y - center.y) < 80) return { type: 'core', side: x < center.x ? 'user' : 'ai' }; return null; }
  function updateBottom(item) {
    const title = document.getElementById('journal-title'), body = document.getElementById('journal-body');
    if (!item) { title.textContent = '观星手记'; body.textContent = '点击星体查看记忆详情'; return; }
    title.textContent = item.label || '未命名记忆'; body.textContent = item.summary || item.content || item.current_status || '暂无摘要';
  }
  function showDetail(item) {
    selected = item; updateBottom(item); const ids = sourceIds(item); const kind = item.kind === 'episode' ? '经历星座' : item.kind === 'saga' ? '长期故事' : item.kind === 'fact' ? '历史记忆' : item.kind === 'core' ? '人格核心' : '实体星体';
    document.getElementById('panel-content').innerHTML = `<h2>${esc(item.label)}</h2><div class="meta">${kind} · 置信度 ${Math.round((Number(item.confidence ?? item.quality_score ?? .6)) * 100)}%</div><div class="summary">${esc(item.summary || item.content || item.current_status || '暂无摘要')}</div><div class="tags"><span class="tag">${esc(item.entity_type || item.category || 'memory')}</span><span class="tag">来源 ${ids.length ? `${ids.length} 条` : '待补充'}</span></div>${item.kind === 'core' ? '' : `<button class="panel-action" id="open-source">打开原始消息</button>${item.kind === 'fact' ? '<button class="panel-action" id="review-memory">标记待确认</button>' : ''}`}`;
    const sourceButton = document.getElementById('open-source'); if (sourceButton) sourceButton.onclick = () => window.lianxinBridge?.openOriginalMessages(JSON.stringify(ids)); const reviewButton = document.getElementById('review-memory'); if (reviewButton) reviewButton.onclick = () => { reviewButton.disabled = true; const finish = ok => { reviewButton.textContent = ok ? '已标记待确认' : '标记失败'; reviewButton.disabled = Boolean(ok); if (!ok) toast('当前环境不支持标记待确认'); }; if (window.lianxinBridge?.queueMemoryReview) window.lianxinBridge.queueMemoryReview(String(item.id), finish); else finish(false); };
    document.getElementById('panel').classList.remove('hidden');
    if (item.kind === 'fact') {
      const actions = document.createElement('div');
      actions.innerHTML = '<button class="panel-action" id="correct-memory">纠正记忆</button><button class="panel-action is-danger" id="delete-memory">删除</button>';
      document.getElementById('panel-content').appendChild(actions);
      document.getElementById('correct-memory').onclick = () => {
        const content = document.getElementById('panel-content');
        if (document.getElementById('memory-editor')) return;
        document.getElementById('correct-memory').disabled = true;
        const editor = document.createElement('textarea'); editor.id = 'memory-editor'; editor.className = 'panel-editor'; editor.value = item.content || item.summary || '';
        const save = document.createElement('button'); save.className = 'panel-action'; save.textContent = '保存纠正';
        const cancel = document.createElement('button'); cancel.className = 'panel-action'; cancel.textContent = '取消';
        content.append(editor, save, cancel); editor.focus();
        save.onclick = () => { const value = editor.value.trim(); if (!value) return toast('记忆内容不能为空'); save.disabled = true; const finish = raw => { let result = raw; try { if (typeof raw === 'string') result = JSON.parse(raw); } catch (_) { result = { ok: false, error: '服务器返回了无效结果' }; } if (!result?.ok) { save.disabled = false; return toast(`纠正失败：${result?.error || '未知错误'}`); } document.getElementById('panel').classList.add('hidden'); refreshSnapshot({ keepView: true }); toast('记忆已纠正，置信度已设为 100%'); }; if (window.lianxinBridge?.correctMemory) window.lianxinBridge.correctMemory(String(item.id), value, finish); else finish({ ok: false, error: '当前环境不支持纠正' }); };
        cancel.onclick = () => showDetail(item);
      };
      document.getElementById('delete-memory').onclick = () => { const summary = item.content || item.summary || ''; if (!confirm(`确定删除这条记忆吗？\n\n${summary}`)) return; const finish = raw => { let result = raw; try { if (typeof raw === 'string') result = JSON.parse(raw); } catch (_) { result = { ok: false, error: '服务器返回了无效结果' }; } if (!result?.ok) return toast(`删除失败：${result?.error || '未知错误'}`); selected = null; document.getElementById('panel').classList.add('hidden'); refreshSnapshot({ keepView: true }); }; if (window.lianxinBridge?.deleteStar) window.lianxinBridge.deleteStar('fact', String(item.id), finish); else finish({ ok: false, error: '当前环境不支持删除' }); };
    } else if (item.kind !== 'core') {
      const actions = document.createElement('div');
      actions.innerHTML = '<button class="panel-action is-danger" id="delete-star">删除星体</button>';
      document.getElementById('panel-content').appendChild(actions);
      document.getElementById('delete-star').onclick = () => {
        const summary = item.summary || item.content || item.current_status || '';
        if (!confirm(`确定从星图删除「${item.label || '该星体'}」吗？\n\n${summary}\n\n原始记忆会保留，但不再显示为星体。`)) return;
        const finish = raw => {
          let result = raw;
          try { if (typeof raw === 'string') result = JSON.parse(raw); } catch (_) { result = { ok: false, error: '服务器返回了无效结果' }; }
          if (!result?.ok) return toast(`删除失败：${result?.error || '未知错误'}`);
          selected = null;
          document.getElementById('panel').classList.add('hidden');
          refreshSnapshot({ keepView: true });
          toast('星体已从星图删除');
        };
        if (window.lianxinBridge?.deleteStar) window.lianxinBridge.deleteStar(item.kind, String(item.id), finish);
        else finish({ ok: false, error: '当前环境不支持删除' });
      };
    }
  }
  function renderDust() {
    const dateSelect = document.getElementById('dust-date'), entries = data.diary || [];
    if (dateSelect && dateSelect.options.length === 1) {
      [...new Set(entries.map(entry => entry.date).filter(Boolean))].forEach(date => { const option = document.createElement('option'); option.value = date; option.textContent = date; dateSelect.appendChild(option); });
    }
    const query = (document.getElementById('dust-query')?.value || '').trim().toLowerCase(), date = dateSelect?.value || 'all';
    const rows = entries.filter(entry => (!query || JSON.stringify(entry).toLowerCase().includes(query)) && (date === 'all' || entry.date === date));
    const body = document.getElementById('dust-body');
    if (!rows.length) { body.innerHTML = '<div class="empty">暂无符合条件的日记条目</div>'; return; }
    let lastDate = '';
    body.innerHTML = rows.map(entry => {
      const heading = entry.date === lastDate ? '' : `<div class="dust-day">${esc(entry.date)}</div>`;
      lastDate = entry.date;
      return `${heading}<button class="dust-entry" data-kind="${esc(entry.target?.[0] ?? entry.kind)}" data-id="${esc(entry.target?.[1] ?? '')}"><span class="dust-kind k-${esc(entry.kind)}">${esc(entry.kindLabel)}</span><span class="dust-time">${esc(entry.time)}</span><strong>${esc(entry.title)}</strong><span class="dust-text">${esc(entry.text)}</span></button>`;
    }).join('');
    body.querySelectorAll('.dust-entry').forEach(button => button.onclick = () => {
      const kind = button.dataset.kind, id = Number(button.dataset.id);
      let item = null;
      if (kind === 'entity') item = entities().find(row => Number(row.id) === id);
      else if (kind === 'fact') item = facts().find(row => Number(row.id) === id);
      else if (kind === 'episode') { const row = (data.episodes || []).find(row => Number(row.id) === id); if (row) item = { ...row, kind: 'episode', label: row.title || '未命名经历', entity_type: 'event' }; }
      else if (kind === 'saga') { const row = (data.sagas || []).find(row => Number(row.id) === id); if (row) item = { ...row, kind: 'saga', label: row.title || '未命名故事', entity_type: 'project' }; }
      if (!item) return toast('这条记录对应的星体已不在星图中');
      const galaxy = galaxyFor(item); activeGalaxy = galaxy; selected = null;
      setLevel('galaxy', galaxy); showDetail(item); setLevel('constellation', galaxy);
      document.getElementById('dust-panel').classList.add('collapsed');
    });
  }
  function showDust() { document.getElementById('dust-panel').classList.toggle('collapsed'); renderDust(); }
  function showModel() { const model = data.model || {}, maintenance = data.maintenance || {}, stats = maintenance.stats || {}; document.getElementById('model-body').innerHTML = `<h3>认知模型状态</h3><span>叙事整合：${esc(model.status || '未运行')}</span><span>候选碎片：${esc(model.candidates || 0)}</span><span>最近完成：${esc(model.finished_at || '暂无')}</span><hr><span>后台维护：${esc(maintenance.status || '未运行')}</span><span>维护统计：清理 ${esc(stats.expired || 0)} · 合并 ${esc(stats.merged || 0)} · 冲突 ${esc(stats.conflicts || 0)}</span><span>维护完成：${esc(maintenance.finished_at || '暂无')}</span>`; document.getElementById('model-panel').classList.toggle('collapsed'); }
  function showHealth() { const rows = facts(), health = data.health || {}, diagnostics = data.diagnostics || {}, quality = health.average_quality != null ? `${Math.round(Number(health.average_quality) * 100)}%` : rows.length ? `${Math.round(rows.reduce((sum, item) => sum + Number(item.quality_score ?? 1), 0) / rows.length * 100)}%` : '0%', conflicts = health.pending_conflicts ?? rows.filter(item => String(item.review_status || '').toLowerCase().includes('conflict')).length, withSource = rows.filter(item => sourceIds(item).length).length, maintenance = data.maintenance || {}; document.getElementById('health-body').innerHTML = `<h3>记忆健康</h3><div class="health-row"><span>有效事实</span><b>${health.active_facts ?? rows.length}</b></div><div class="health-row"><span>平均质量</span><b>${quality}</b></div><div class="health-row"><span>存在来源</span><b>${withSource}</b></div><div class="health-row"><span>待审/冲突</span><b>${conflicts}</b></div><div class="health-row"><span>诊断请求</span><b>${diagnostics.requests?.total ?? 0}</b></div><div class="health-row"><span>维护状态</span><b>${esc(maintenance.status || '未运行')}</b></div>`; document.getElementById('health-panel').classList.remove('collapsed'); }
  function viewSnapshot() { return { zoom, panX, panY, level, galaxy: activeGalaxy?.id || null, searchQuery, timeFrom, timeTo, showAllText, showEventDetails, visible: [...visibleGalaxies] }; }
  function restoreView(snapshot) { if (!snapshot) return; zoom = Number(snapshot.zoom) || 1; panX = Number(snapshot.panX) || 0; panY = Number(snapshot.panY) || 0; searchQuery = String(snapshot.searchQuery || ''); timeFrom = String(snapshot.timeFrom || ''); timeTo = String(snapshot.timeTo || ''); showAllText = snapshot.showAllText !== false; setEventDetails(snapshot.showEventDetails !== false); visibleGalaxies = new Set(snapshot.visible?.length ? snapshot.visible : GALAXIES.map(g => g.id)); activeGalaxy = GALAXIES.find(g => g.id === snapshot.galaxy) || null; invalidateFilters(); setLevel(snapshot.level === 'galaxy' && activeGalaxy ? 'galaxy' : 'universe', activeGalaxy); document.getElementById('memory-search').value = searchQuery; document.getElementById('time-from').value = timeFrom; document.getElementById('time-to').value = timeTo; }
  function replayTimeline() { const dates = [...new Set([...entities(), ...facts(), ...(data.episodes || []), ...(data.sagas || [])].map(itemDate).filter(Boolean))].sort(); if (dates.length < 2) return toast('当前记忆还没有足够的时间节点'); if (replayTimer) { clearInterval(replayTimer); replayTimer = null; toast('已停止时间回放'); return; } let index = 0; timeFrom = ''; timeTo = dates[0]; document.getElementById('timeline-panel').classList.remove('collapsed'); invalidateFilters(); replayTimer = setInterval(() => { timeTo = dates[index++]; document.getElementById('time-to').value = timeTo; invalidateFilters(); if (index >= dates.length) { clearInterval(replayTimer); replayTimer = null; toast('时间回放完成'); } }, 700); }
  function showTooltip(target, x, y) { const tip = document.getElementById('tooltip'); if (!target || !showAllText) { tip.style.display = 'none'; return; } const label = target.type === 'galaxy' ? `${target.galaxy.name} · ${galaxyItems(target.galaxy).length} 星座` : target.type === 'core' ? `${target.side === 'user' ? core.user : core.assistant} · 双星核心` : target.item?.label || ''; tip.textContent = label; tip.style.left = `${Math.min(innerWidth - 280, x + 14)}px`; tip.style.top = `${Math.min(innerHeight - 46, y + 14)}px`; tip.style.display = 'block'; }
  function setLevel(next, galaxy = activeGalaxy) { level = next; activeGalaxy = galaxy || activeGalaxy; markInteraction(); const path = next === 'universe' ? '记忆宇宙 · 双星核心' : `记忆宇宙 · ${activeGalaxy?.name || ''} · ${next === 'galaxy' ? '星座导航' : next === 'constellation' ? '星体关联' : '记忆详情'}`; document.getElementById('breadcrumb').textContent = path; document.getElementById('back').style.display = next === 'universe' ? 'none' : 'block'; }
  function setEventDetails(visible) { showEventDetails = Boolean(visible); const button = document.getElementById('details-toggle'); if (button) button.classList.toggle('active', !showEventDetails); }
  function rebuildFilters() { const nav = document.getElementById('filters'); nav.querySelectorAll('.galaxy-pill').forEach(button => button.remove()); GALAXIES.forEach(galaxy => { const button = document.createElement('button'); button.className = 'pill galaxy-pill'; button.textContent = galaxy.name; button.onclick = () => { activeGalaxy = galaxy; selected = null; setLevel('galaxy', galaxy); nav.querySelectorAll('.pill').forEach(item => item.classList.remove('active')); button.classList.add('active'); }; nav.appendChild(button); }); }
  function updateCount() { document.getElementById('count').textContent = `· ${(data.entities || []).length + (data.facts || []).length} fragments / ${GALAXIES.length} galaxies`; }
  function refreshSnapshot(options) {
    const opts = options || {};
    const view = opts.keepView ? viewSnapshot() : null;
    if (!window.lianxinBridge?.refreshSnapshot) { location.reload(); return; }
    window.lianxinBridge.refreshSnapshot(raw => {
      try {
        const next = JSON.parse(raw || '{}');
        if (next.error) throw new Error(next.error);
        data = next; entityCache = null; factCache = null;
        layoutCache.clear(); galaxyItemsCache.clear(); selected = null;
        rebuildFilters(); updateCount();
        const dateSelect = document.getElementById('dust-date');
        if (dateSelect) dateSelect.innerHTML = '<option value="all">全部日期</option>';
        if (view) {
          coreOrbit = false;
          restoreView({ ...view, level: 'galaxy' });
          updateBottom(null);
        } else {
          setLevel('universe', null);
          updateBottom(null);
          toast('记忆快照已刷新');
        }
      } catch (error) { toast(`刷新失败：${error.message}`); }
    });
  }
  let toastTimer; function toast(message) { const element = document.getElementById('toast'); element.textContent = message; element.classList.add('toast-show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => element.classList.remove('toast-show'), 2200); }
  function init() {
    resize(); rebuildFilters(); setLevel('universe', null); updateBottom(null); updateCount();
    ['pointerdown', 'pointermove', 'wheel', 'keydown', 'touchstart'].forEach(type => window.addEventListener(type, markInteraction, { passive: true }));
    document.addEventListener('visibilitychange', () => { animationActive = !document.hidden; if (animationActive) markInteraction(); });
    window.lianxinSetConstellationActive = active => { animationActive = Boolean(active); if (animationActive) markInteraction(); };
    document.getElementById('details-toggle')?.addEventListener('click', () => { document.getElementById('galaxy-controls')?.classList.toggle('collapsed'); setEventDetails(!showEventDetails); toast(showEventDetails ? '已显示事件详细内容' : '已隐藏事件详细内容'); });
    document.getElementById('close').onclick = () => document.getElementById('panel').classList.add('hidden'); document.getElementById('refresh').onclick = refreshSnapshot; document.getElementById('stardust').onclick = showDust; document.getElementById('model-toggle').onclick = showModel; document.getElementById('health-toggle').onclick = showHealth; document.getElementById('health-close').onclick = () => document.getElementById('health-panel').classList.add('collapsed'); document.getElementById('replay-toggle').onclick = replayTimeline; document.getElementById('filters').querySelector('[data-filter="all"]').onclick = () => { visibleGalaxies = new Set(GALAXIES.map(galaxy => galaxy.id)); document.querySelectorAll('.galaxy-dot').forEach(dot => dot.classList.remove('off')); activeGalaxy = null; selected = null; coreOrbit = false; setLevel('universe', null); document.querySelectorAll('.pill').forEach(item => item.classList.remove('active')); document.querySelector('.pill[data-filter="all"]')?.classList.add('active'); toast('已显示全部记忆星系'); }; document.getElementById('dust-close').onclick = () => document.getElementById('dust-panel').classList.add('collapsed'); document.getElementById('model-close').onclick = () => document.getElementById('model-panel').classList.add('collapsed');
    const search = document.getElementById('memory-search'); search.addEventListener('input', event => { searchQuery = event.target.value.trim().toLowerCase(); invalidateFilters(); }); const from = document.getElementById('time-from'), to = document.getElementById('time-to'); from.addEventListener('change', event => { timeFrom = event.target.value; invalidateFilters(); }); to.addEventListener('change', event => { timeTo = event.target.value; invalidateFilters(); }); document.getElementById('time-clear').onclick = () => { timeFrom = ''; timeTo = ''; from.value = ''; to.value = ''; invalidateFilters(); }; document.getElementById('save-view').onclick = () => { localStorage.setItem('lianxin-memory-view', JSON.stringify(viewSnapshot())); toast('视图已保存'); }; document.getElementById('load-view').onclick = () => { try { restoreView(JSON.parse(localStorage.getItem('lianxin-memory-view') || 'null')); toast('视图已恢复'); } catch (_) { toast('没有可恢复的视图'); } }; document.getElementById('reset-view').onclick = () => { zoom = 1; panX = panY = 0; searchQuery = timeFrom = timeTo = ''; invalidateFilters(); search.value = ''; from.value = ''; to.value = ''; setLevel('universe', null); toast('视图已重置'); };
    const controls = document.getElementById('galaxy-controls'), dots = document.getElementById('galaxy-dots'); GALAXIES.forEach(galaxy => { const row = document.createElement('div'); row.className = 'galaxy-dot-row'; row.innerHTML = `<span class="galaxy-dot" style="color:${galaxy.color};background:${galaxy.color}"></span><span>${galaxy.name}</span>`; row.onclick = () => { const dot = row.querySelector('.galaxy-dot'); if (visibleGalaxies.has(galaxy.id)) { visibleGalaxies.delete(galaxy.id); dot.classList.add('off'); } else { visibleGalaxies.add(galaxy.id); dot.classList.remove('off'); } markInteraction(); }; dots.appendChild(row); }); document.getElementById('galaxy-controls-close').onclick = () => controls.classList.add('collapsed');
    const settingsPanel = document.getElementById('settings-panel'); document.getElementById('settings-toggle')?.addEventListener('click', () => settingsPanel.classList.toggle('collapsed')); document.getElementById('settings-close').onclick = () => settingsPanel.classList.add('collapsed'); document.getElementById('bridges-check').onchange = event => { bridgesEnabled = event.target.checked; }; document.getElementById('motion-check').onchange = event => { motionEnabled = event.target.checked; }; document.getElementById('parallax-check').onchange = event => { starParallaxEnabled = event.target.checked; }; document.getElementById('font-size-range').oninput = event => { fontSize = Number(event.target.value); }; document.getElementById('labels-toggle').onclick = event => { showAllText = !showAllText; event.currentTarget.classList.toggle('active', !showAllText); toast(showAllText ? '已显示星体文字' : '已隐藏星体文字'); }; document.getElementById('fullscreen-toggle').onclick = () => { if (window.lianxinBridge?.toggleFullscreen) window.lianxinBridge.toggleFullscreen(); else if (!document.fullscreenElement) document.documentElement.requestFullscreen?.(); else document.exitFullscreen?.(); };
    document.getElementById('dust-query')?.addEventListener('input', renderDust); document.getElementById('dust-date')?.addEventListener('change', renderDust);
    map.addEventListener('mousemove', event => { mx = (event.offsetX / W - .5) * 2; my = (event.offsetY / H - .5) * 2; if (!dragging) { const next = hit(event.offsetX, event.offsetY); if (next?.item !== hover?.item) hoverStartedAt = time; hover = next; showTooltip(hover, event.clientX, event.clientY); } }); map.addEventListener('mouseleave', () => { mx = my = 0; hover = null; showTooltip(null); }); map.addEventListener('wheel', event => { event.preventDefault(); zoom = Math.max(.55, Math.min(2.5, zoom * (event.deltaY < 0 ? 1.1 : .9))); }, { passive: false }); map.addEventListener('mousedown', event => { dragging = true; moved = false; map.classList.add('dragging'); lastX = event.clientX; lastY = event.clientY; }); window.addEventListener('mouseup', () => { dragging = false; map.classList.remove('dragging'); }); window.addEventListener('mousemove', event => { if (dragging) { const dx = event.clientX - lastX, dy = event.clientY - lastY; if (Math.abs(dx) + Math.abs(dy) > 2) moved = true; panX += dx; panY += dy; lastX = event.clientX; lastY = event.clientY; } });
    let touchDistance = 0; map.addEventListener('touchstart', event => { if (event.touches.length === 2) touchDistance = Math.hypot(event.touches[1].clientX - event.touches[0].clientX, event.touches[1].clientY - event.touches[0].clientY); }, { passive: true }); map.addEventListener('touchmove', event => { if (event.touches.length === 2 && touchDistance) { event.preventDefault(); const distance = Math.hypot(event.touches[1].clientX - event.touches[0].clientX, event.touches[1].clientY - event.touches[0].clientY); zoom = Math.max(.55, Math.min(2.5, zoom * distance / touchDistance)); touchDistance = distance; } }, { passive: false }); map.addEventListener('touchend', () => { touchDistance = 0; });
    map.addEventListener('click', event => { if (moved) return; const target = hit(event.offsetX, event.offsetY); if (!target) return; if (target.type === 'galaxy') { activeGalaxy = target.galaxy; setLevel('galaxy', target.galaxy); } else if (target.type === 'item') { if (level === 'galaxy') { activeGalaxy = activeGalaxy || galaxyFor(target.item); showDetail(target.item); setLevel('constellation', activeGalaxy); } else if (level === 'constellation') { showDetail(target.item); setLevel('star', activeGalaxy); } else { showDetail(target.item); } } else if (target.type === 'core') { selected = { kind: 'core', id: `${target.side}-core`, side: target.side, label: target.side === 'user' ? core.user : core.assistant, entity_type: 'persona' }; coreOrbit = true; orbitPhase = 0; setLevel('constellation', GALAXIES.find(g => g.id === 'persona')); showModel(); } });
    map.addEventListener('contextmenu', event => { event.preventDefault(); const target = hit(event.offsetX, event.offsetY); if (target?.type === 'item') { showDetail(target.item); toast('已打开星体操作面板'); } else toast('右键星体可查看操作'); }); document.getElementById('back').onclick = () => { if (level === 'star') { setLevel('constellation', activeGalaxy); } else if (level === 'constellation') { selected = null; coreOrbit = false; setLevel('galaxy', activeGalaxy); } else { coreOrbit = false; setLevel('universe', null); } }; window.addEventListener('keydown', event => { if (event.target.matches('input,select,textarea')) return; if (event.key === '0' || event.key === '`') setLevel('universe', null); else if (event.key === 'Escape') document.getElementById('back').click(); else if (/^[1-6]$/.test(event.key)) { activeGalaxy = GALAXIES[Number(event.key) - 1]; setLevel('galaxy', activeGalaxy); } }); window.addEventListener('resize', resize); draw();
  }
  init();
})();
