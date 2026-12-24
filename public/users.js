const msgBox = document.getElementById('userMsg');
const tableBody = document.getElementById('usersBody');
const addForm = document.getElementById('addUserForm');

function showMsg(text, isErr = false) {
  if (!msgBox) return;
  msgBox.textContent = text;
  msgBox.className = isErr ? 'error' : 'unauth-msg';
  msgBox.style.fontSize = '13.5px';
  msgBox.style.marginBottom = '12px';
  msgBox.hidden = false;
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function loadUsers() {
  const res = await fetch('/api/users');
  if (res.status === 401) return (location.href = '/login');
  if (!res.ok) return;
  const { users } = await res.json();
  tableBody.innerHTML = users.map(u => `<tr>
    <td><b>${esc(u.username)}</b></td>
    <td>${esc(u.name)}</td>
    <td>
      <select class="m-select" style="width:auto;height:30px;padding:2px 8px" data-role-user="${esc(u.username)}">
        <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>admin</option>
        <option value="user" ${u.role === 'user' ? 'selected' : ''}>user</option>
      </select>
    </td>
    <td><span class="status-badge ${u.enabled ? 'active' : 'disabled'}">${u.enabled ? 'Active' : 'Disabled'}</span></td>
    <td>${u.passes}</td>
    <td>₹${Number(u.total || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
    <td>
      <div class="inline-form">
        <input type="password" placeholder="New password (min 12)" minlength="12" data-pw-input="${esc(u.username)}">
        <button type="button" class="btn-xs teal" data-pw-btn="${esc(u.username)}">Set PW</button>
        <button type="button" class="btn-xs ${u.enabled ? 'red' : 'gray'}" data-toggle-user="${esc(u.username)}">${u.enabled ? 'Disable' : 'Enable'}</button>
        <a class="btn-xs gray" href="/admin?member=${encodeURIComponent(u.username)}">View Data</a>
      </div>
    </td>
  </tr>`).join('');
}

if (tableBody) {
  tableBody.addEventListener('change', async e => {
    const sel = e.target.closest('select[data-role-user]');
    if (!sel) return;
    const res = await fetch(`/api/users/${encodeURIComponent(sel.dataset.roleUser)}/role`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: sel.value }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) showMsg(d.error || 'Could not update role', true);
    else showMsg(`Updated role for ${sel.dataset.roleUser}`);
    loadUsers();
  });

  tableBody.addEventListener('click', async e => {
    const toggleBtn = e.target.closest('button[data-toggle-user]');
    if (toggleBtn) {
      const res = await fetch(`/api/users/${encodeURIComponent(toggleBtn.dataset.toggleUser)}/toggle`, { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) showMsg(d.error || 'Could not update status', true);
      else showMsg(`Updated status for ${toggleBtn.dataset.toggleUser}`);
      return loadUsers();
    }
    const pwBtn = e.target.closest('button[data-pw-btn]');
    if (pwBtn) {
      const uname = pwBtn.dataset.pwBtn;
      const input = tableBody.querySelector(`input[data-pw-input="${CSS.escape(uname)}"]`);
      const pw = input ? input.value : '';
      if (!pw || pw.length < 12) return showMsg('Password must be at least 12 characters.', true);
      const res = await fetch(`/api/users/${encodeURIComponent(uname)}/password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) showMsg(d.error || 'Could not reset password', true);
      else { showMsg(`Password updated for ${uname}`); input.value = ''; }
    }
  });
}

if (addForm) {
  addForm.addEventListener('submit', async e => {
    e.preventDefault();
    const res = await fetch('/api/users', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(new FormData(addForm))),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg(d.error || 'Could not add user', true);
    addForm.reset();
    showMsg(`User ${d.username} created.`);
    loadUsers();
  });
}

loadUsers();
