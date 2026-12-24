const C = window.CURRENCY || '₹';
const LABELS = window.CHARGE_LABELS || ['Agency charge', 'Service charge'];
const IS_ADMIN = Boolean(window.IS_ADMIN);
const money = n => C + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = d => new Date(d.length === 10 ? d + 'T00:00:00' : d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
const filter = document.getElementById('filter');

async function load() {
  const params = new URLSearchParams(new FormData(filter));
  document.getElementById('csv').href = '/api/export.csv?' + params;
  const res = await fetch('/api/passes?' + params);
  if (res.status === 401) return (location.href = '/login');
  const { passes, daily, totals, members } = await res.json();

  document.getElementById('stats').innerHTML = [
    ['Collected today', money(totals.today)],
    ['Total collected', money(totals.total)],
    [LABELS[0], money(totals.entry)],
    [LABELS[1], money(totals.service)],
    ['Passes', totals.passes],
    ['Travellers', totals.travellers],
  ].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join('');

  const memberBox = document.getElementById('memberStats');
  if (memberBox && IS_ADMIN && Array.isArray(members)) {
    memberBox.innerHTML = `<thead><tr><th>Member</th><th>Role</th><th>Passes</th><th>Travellers</th><th>Total</th></tr></thead><tbody>` +
      members.map(m => `<tr><td><b>${esc(m.username)}</b> <small class="muted">${esc(m.name)}</small></td>
        <td><span class="role-badge ${esc(m.role)}">${esc(m.role)}</span></td>
        <td>${m.passes}</td><td>${m.travellers}</td><td><b>${money(m.total)}</b></td></tr>`).join('') + '</tbody>';
  }

  document.getElementById('daily').innerHTML = `<thead><tr><th>Date</th><th>Passes</th><th>Travellers</th><th>${esc(LABELS[0])}</th><th>${esc(LABELS[1])}</th><th>Total</th></tr></thead><tbody>` +
    (daily.length ? daily.map(d => `<tr><td>${fmt(d.date)}</td><td>${d.passes}</td><td>${d.travellers}</td><td>${money(d.entry)}</td><td>${money(d.service)}</td><td><b>${money(d.total)}</b></td></tr>`).join('')
      : '<tr><td colspan="6" class="muted">No passes yet</td></tr>') + '</tbody>';

  const memberHead = IS_ADMIN ? '<th>Member</th>' : '';
  const colSpan = IS_ADMIN ? 9 : 8;
  document.getElementById('passes').innerHTML = `<thead><tr><th>Booking no.</th><th>Issued</th>${memberHead}<th>Guest</th><th>Trip</th><th>Pax</th><th>Mode</th><th>Total</th><th>Actions</th></tr></thead><tbody>` +
    (passes.length ? passes.map(p => `<tr class="${p.status}">
      <td><a href="/pass/${p.id}">${esc(p.bookingNo)}</a></td>
      <td>${fmt(p.createdAt)}</td>
      ${IS_ADMIN ? `<td><span class="role-badge ${esc(p.createdByRole || 'user')}">${esc(p.createdBy || 'admin')}</span></td>` : ''}
      <td>${esc(p.name)}<br><small class="muted">${esc(p.mobile || '')}${p.idNumber ? ' · ' + esc(p.idType) : ''}</small></td>
      <td>${esc(p.destination)}<br><small class="muted">${fmt(p.from)} → ${fmt(p.to)}</small></td>
      <td>${p.travellers}</td>
      <td>${esc(p.paymentMode || 'Cash')}</td>
      <td>${money(p.total)}</td>
      <td style="white-space:nowrap">
        <a class="btn-xs teal" href="/pass/${p.id}">Print</a>
        <button class="btn-xs gray" data-id="${p.id}" data-s="${p.status === 'active' ? 'cancelled' : 'active'}">${p.status === 'active' ? 'Cancel' : 'Restore'}</button>
        ${IS_ADMIN ? `<button class="btn-xs red" data-del="${p.id}">Delete</button>` : ''}
      </td></tr>`).join('')
      : `<tr><td colspan="${colSpan}" class="muted">No passes match</td></tr>`) + '</tbody>';
}

filter.addEventListener('submit', e => { e.preventDefault(); load(); });
document.getElementById('passes').addEventListener('click', async e => {
  const delBtn = e.target.closest('button[data-del]');
  if (delBtn) {
    if (!confirm('Permanently delete this booking? This cannot be undone.')) return;
    await fetch(`/api/passes/${delBtn.dataset.del}`, { method: 'DELETE' });
    return load();
  }
  const b = e.target.closest('button[data-id]');
  if (!b) return;
  if (b.dataset.s === 'cancelled' && !confirm('Cancel this pass? Its fee will be left out of the totals.')) return;
  await fetch(`/api/passes/${b.dataset.id}/status`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: b.dataset.s }) });
  load();
});
load();
