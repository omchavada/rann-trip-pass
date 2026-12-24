const form = document.getElementById('issueForm');
const err = document.getElementById('formErr');
const rates = window.RATES || {
  adult: { entry: 100, service: 40 },
  child: { entry: 50, service: 20 },
  twoWheeler: { entry: 0, service: 0 },
  fourWheeler: { entry: 0, service: 0 },
};

const addVehicleBtn = document.getElementById('addVehicleBtn');
const extraVehiclesBox = document.getElementById('extraVehicles');

function calcDays() {
  const f = form.from.value;
  const t = form.to.value;
  if (!f || !t) return 0;
  return Math.round((new Date(t + 'T00:00:00') - new Date(f + 'T00:00:00')) / 86400000) + 1;
}

function getVehicleCounts() {
  let twoWheeler = 0;
  let fourWheeler = 0;
  const countType = val => {
    if (val === 'Two Wheeler') twoWheeler++;
    else if (val === 'Four Wheeler') fourWheeler++;
  };
  countType(form.vehicleType.value);
  extraVehiclesBox.querySelectorAll('select[name="extraVehicleType"]').forEach(sel => countType(sel.value));
  return { twoWheeler, fourWheeler };
}

function fmt2(n) {
  return Number(n || 0).toFixed(2);
}

function updateSummary() {
  const d = Math.max(0, calcDays());
  form.duration.value = d > 0 ? d : 0;

  const adult = Math.max(0, parseInt(form.adult.value, 10) || 0);
  const child = Math.max(0, parseInt(form.child.value, 10) || 0);
  const { twoWheeler, fourWheeler } = getVehicleCounts();

  form.totalTravellers.value = adult + child;

  const rows = [
    ['adult', adult],
    ['child', child],
    ['twoWheeler', twoWheeler],
    ['fourWheeler', fourWheeler],
  ];

  let perDay = 0;
  for (const [key, qty] of rows) {
    const r = rates[key] || { entry: 0, service: 0 };
    const line = qty * (r.entry + r.service);
    perDay += line;
    const cntEl = document.getElementById('sum-count-' + key);
    const totEl = document.getElementById('sum-total-' + key);
    if (cntEl) cntEl.textContent = qty;
    if (totEl) totEl.textContent = fmt2(line);
  }

  const grandTotal = d > 0 ? perDay * d : 0;
  document.getElementById('sum-count-all').textContent = adult + child;
  document.getElementById('sum-total-all').textContent = fmt2(perDay);
  document.getElementById('grandTotalText').textContent = `Grand Total : ${fmt2(grandTotal)} /-`;
  document.getElementById('grandTotalSub').textContent = `(${fmt2(perDay)} X ${d} Days)`;

  form.totalAmount.value = fmt2(grandTotal);

  const collected = parseFloat(form.amountCollected.value);
  if (!Number.isNaN(collected)) {
    form.returnAmount.value = fmt2(Math.max(0, collected - grandTotal));
  } else {
    form.returnAmount.value = '0.00';
  }
}

function updatePaymentMode() {
  const isCard = form.paymentMode.value === 'Card';
  form.cardLast4.disabled = !isCard;
  form.cardLast4.placeholder = isCard ? 'Enter last 4 digits' : 'Not required';
  if (!isCard) form.cardLast4.value = '';
}

if (addVehicleBtn && extraVehiclesBox) {
  addVehicleBtn.addEventListener('click', () => {
    const row = document.createElement('div');
    row.className = 'extra-vehicle-row';
    row.innerHTML = `<select name="extraVehicleType" class="m-select">
        <option value="">Select Vehicle Type</option>
        <option value="Two Wheeler">Two Wheeler</option>
        <option value="Four Wheeler">Four Wheeler</option>
        <option value="Bus / Tempo Traveller">Bus / Tempo Traveller</option>
        <option value="Other">Other</option>
      </select>
      <input type="text" name="extraVehicleNo" class="m-input" placeholder="Enter vehicle number" maxlength="15">
      <button type="button" class="remove-veh-btn" title="Remove vehicle">&times;</button>`;
    row.querySelector('.remove-veh-btn').addEventListener('click', () => {
      row.remove();
      updateSummary();
    });
    extraVehiclesBox.appendChild(row);
    updateSummary();
  });
}

const fileInput = document.getElementById('idProofFile');
if (fileInput) {
  fileInput.addEventListener('change', () => {
    err.hidden = true;
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    const extOk = /\.(pdf|gif|jpeg|png|jpg)$/i.test(f.name);
    if (!extOk) {
      err.textContent = 'Upload only pdf, gif, jpeg, png, jpg.';
      err.hidden = false;
      fileInput.value = '';
      return;
    }
    if (f.size > 2 * 1024 * 1024) {
      err.textContent = 'Maximum file size is 2 MB.';
      err.hidden = false;
      fileInput.value = '';
    }
  });
}

form.addEventListener('input', updateSummary);
form.addEventListener('change', () => {
  updatePaymentMode();
  updateSummary();
});

updatePaymentMode();
updateSummary();

form.addEventListener('submit', async e => {
  e.preventDefault();
  err.hidden = true;

  const { twoWheeler, fourWheeler } = getVehicleCounts();
  const extraVehicles = [];
  extraVehiclesBox.querySelectorAll('.extra-vehicle-row').forEach(r => {
    const type = r.querySelector('select[name="extraVehicleType"]').value;
    const number = r.querySelector('input[name="extraVehicleNo"]').value.trim();
    if (type || number) extraVehicles.push({ type, number });
  });

  const payload = {
    touristType: form.touristType.value,
    from: form.from.value,
    to: form.to.value,
    name: form.name.value,
    gender: form.gender.value,
    age: form.age.value,
    mobile: form.mobile.value,
    email: form.email.value,
    adult: form.adult.value,
    child: form.child.value,
    twoWheeler,
    fourWheeler,
    idType: form.idType.value,
    idNumber: form.idNumber.value,
    idProofFileName: fileInput && fileInput.files[0] ? fileInput.files[0].name : '',
    vehicleType: form.vehicleType.value,
    vehicle: form.vehicle.value,
    vehicles: extraVehicles,
    paymentMode: form.paymentMode.value,
    cardLast4: form.cardLast4.value,
    amountCollected: form.amountCollected.value,
    returnAmount: form.returnAmount.value,
  };

  const res = await fetch('/api/passes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    err.textContent = data.error || 'Could not create booking';
    err.hidden = false;
    err.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  location.href = '/pass/' + data.id;
});
