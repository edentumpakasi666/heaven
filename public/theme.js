(function () {
  const get = () => { try { return localStorage.getItem('heaven-theme') || 'riso'; } catch { return 'riso'; } };
  document.documentElement.dataset.theme = get();
  window.toggleTheme = () => {
    const next = document.documentElement.dataset.theme === 'riso' ? 'malam' : 'riso';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('heaven-theme', next); } catch {}
  };
})();
