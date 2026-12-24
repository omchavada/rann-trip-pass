const toggleBtn = document.getElementById('sidebarToggle');
const shell = document.getElementById('appShell');

if (toggleBtn && shell) {
  toggleBtn.addEventListener('click', () => {
    if (window.innerWidth <= 900) {
      shell.classList.toggle('sidebar-open');
    } else {
      shell.classList.toggle('sidebar-collapsed');
    }
  });
}
