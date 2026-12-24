# Alternative: deploying on Render (paid)

Not needed if you use Netlify (see DEPLOY.md in the main folder).

Cost when checked in December 2026: about $7.25 a month ($7 service + $0.25 for a 1 GB disk), before tax.
Don't switch to the free plan. It has no disk, so bookings would be lost on every restart.

## 1. Before you start

In `settings.json`, put in your real phone number and check `chargeLabels` and `fees`.

## 2. Put the code in a private GitHub repo

On github.com, create a new repository named `rann-trip-pass`. Choose **Private** and add no other files. Then on your Mac:

```bash
cd ~/coding/project/rann-trip-pass
git init -b main
git add .
git status --short
```

**Check the list before going on.** It must not show `data/`, `node_modules/` or `backup-before-security/`. Then:

```bash
git commit -m "Booking app"
git remote add origin https://github.com/YOUR_GITHUB_NAME/rann-trip-pass.git
git push -u origin main
```

## 3. Create it on Render

1. Sign up at render.com and add your payment method.
2. Choose **New → Blueprint**, connect GitHub, and give Render access to only this repo.
3. Render reads `render.yaml` and shows one web service with a disk. Approve it.
4. Wait until the service shows **Live**.

## 4. Save the encryption key

Open the service, then **Environment**, and reveal `DATA_KEY`. **Save it in your password manager now.**
Without it, your bookings and backups cannot be opened. Never change it, and never paste it into a chat.

## 5. Create the first admin

Open the service's **Shell** page and run:

```bash
DATA_DIR=/var/data npm run create-admin
```

Choose a new password, not one of the old ones. It stays hidden while you type.

Open your `https://….onrender.com` address, sign in, and add staff under **User Manage**.

## 6. Check it

- `/login` opens with a padlock, and `/setup` says it can't be found.
- Make a test booking, then choose **Manual Deploy → Restart service**. The booking must still be there after you sign in again.
- In the Shell, `head -c 60 /var/data/passes.json` shows `"enc"`.
- In **Login History**, the IP is your own (compare with whatismyip.com).

Then delete the test booking.

## Backups

Render takes a disk snapshot every day and keeps it for 7 days. Also save your own copy every week. In the Shell:

```bash
tar -czf /tmp/rann-backup.tar.gz -C /var/data . && wormhole send /tmp/rann-backup.tar.gz
```

On your Mac, run `brew install magic-wormhole` once, then the `wormhole receive …` command it shows you.
Don't share that code with anyone.

## Later

- **Update the app:** `git add . && git commit -m "Update" && git push`. Render deploys it by itself. The site is down briefly and everyone has to sign in again.
- **Forgotten password:** run the step 5 command with the same username.
- **Own domain:** service → **Settings → Custom Domains**.
- **Problems:** check the service's **Logs** page.
