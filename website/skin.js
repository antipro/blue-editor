// 放在样式表之前，首次绘制就沿用另一页选好的皮肤。
const blueSkin = (() => {
  const skins = [
    ['porcelain', '青瓷', '#FCFEFF', '#E1EEF2', '#1954BC'],
    ['paper', '笺纸', '#FFF4DB', '#EDDBBA', '#9F3021'],
    ['editorial', '刊物', '#F5F6EC', '#D8E2D6', '#005B40'],
    ['midnight', '深靛', '#182740', '#0D172C', '#7DCFFF'],
    ['obsidian', '玄石', '#1C1E1B', '#10110F', '#B7D77D'],
    ['dusk', '松烟', '#201C18', '#161311', '#D4A36A'],
  ];
  const key = 'blue-editor:skin';
  const dark = matchMedia('(prefers-color-scheme: dark)');
  let current;
  function paint(id) {
    const [skin, name] = skins.find(item => item[0] === id) || skins[0];
    document.documentElement.dataset.skin = skin;
    const label = document.querySelector('#skin-name');
    if (label) label.textContent = name;
    for (const button of document.querySelectorAll('[data-theme]')) button.setAttribute('aria-pressed', button.dataset.theme === skin);
    for (const toggle of document.querySelectorAll('[data-system]')) toggle.checked = current === 'system';
    document.dispatchEvent(new Event('skinchange'));
  }
  function restore() { paint(current === 'system' ? dark.matches ? 'midnight' : 'porcelain' : current); }
  function choose(id) {
    current = id;
    restore();
    try { localStorage.setItem(key, id); } catch { /* 仅本页生效。 */ }
  }
  try { current = localStorage.getItem(key); } catch { /* 使用青瓷。 */ }
  restore();
  dark.addEventListener('change', restore);
  window.addEventListener('pageshow', restore);
  window.addEventListener('storage', event => {
    if (event.key === key) { current = event.newValue; restore(); }
  });
  function render(parent) {
    for (const [id, name, page, panel, accent] of skins) {
      const button = document.createElement('button');
      button.dataset.theme = id;
      button.setAttribute('aria-label', name);
      button.title = name;
      button.style.setProperty('--dot', accent);
      if (parent.id !== 'palette') {
        const label = document.createElement('span');
        label.textContent = name;
        button.append(label);
        button.style.setProperty('--panel', panel);
        button.style.setProperty('--page', page);
        button.style.setProperty('--dye', accent);
      }
      button.onclick = () => choose(id);
      button.onpointerenter = event => { if (event.pointerType === 'mouse') paint(id); };
      button.onpointerleave = restore;
      parent.append(button);
    }
    restore();
  }
  return { render, choose, skins, paint, restore };
})();
