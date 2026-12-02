// Toggle de tema
function toggleTheme() {
  const html = document.documentElement;
  const current = html.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  localStorage.setItem('uiTheme', next);
  document.getElementById('themeBtn').innerHTML = ic(next === 'dark' ? 'moon' : 'sun');
  if (document.getElementById('uiThemeSel')) document.getElementById('uiThemeSel').value = next;
}
(function() {
  const saved = localStorage.getItem('uiTheme');
  if (saved) {
    document.documentElement.setAttribute('data-theme', saved);
    document.getElementById('themeBtn').innerHTML = ic(saved === 'dark' ? 'moon' : 'sun');
  }
})();
