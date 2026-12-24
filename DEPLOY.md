# Deploying free: Netlify + Neon

Netlify runs the site. Neon stores the data. Customer details are encrypted before they reach Neon.

## 1. Before you start

In `settings.json`, put in your real phone number and check `chargeLabels` and `fees`. Then on your Mac:

```bash
cd ~/coding/project/rann-trip-pass
npm install
```

You need Node 22 or 24 (`node -v`).

## 2. Create the database

1. Sign up at neon.com and create a project. Choose **AWS** and the region **US East (Ohio)**, because Netlify's free plan runs there.
2. Press **Connect** and copy the connection string. It starts with `postgresql://`. It contains a password, so treat it like one.
3. On your Mac, run this and paste the string when asked. It stays hidden:

```bash
npm run live:setup
```

This tests the connection, creates an encryption key, and saves both in a file named `.env.live`.

**Save both values in your password manager now.** Without `DATA_KEY`, your bookings and backups cannot be opened. Never change it, and never paste either value into a chat.

## 3. Create your admin login

```bash
npm run live:admin
```

Choose a new password, not one of the old ones.

## 4. Put the code in a private GitHub repo

On github.com, create a repository named `rann-trip-pass`. Choose **Private** and add no other files. Then:

```bash
git init -b main
git add .
git status --short
```

**Check the list before going on.** It must not show `.env.live`, `data/`, `backups/` or `node_modules/`. Then:

```bash
git commit -m "Booking app"
git remote add origin https://github.com/YOUR_GITHUB_NAME/rann-trip-pass.git
git push -u origin main
```

## 5. Create the site on Netlify

1. Sign up at netlify.com and import the project from GitHub. Give Netlify access to only this repo.
2. Leave the build settings alone. They come from `netlify.toml`.
3. Add two environment variables, `DATABASE_URL` and `DATA_KEY`. Copy the values from `.env.live` without the quote marks, and mark them as secret if asked.
4. Deploy.

If you see "The site is not set up yet", a variable is missing. Add it under the project's environment variables, then deploy again.

## 6. Check it

- `/login` opens with a padlock, and `/setup` says it can't be found.
- Sign in, make a test booking and print it. Sign out and in again: the booking is still there.
- In **Login History**, the IP is your own (compare with whatismyip.com).
- Run `npm run live:backup`. It should say it saved 1 booking.

Then delete the test booking and add staff under **User Manage**.

## Backups: do this every week

```bash
npm run live:backup
```

It saves an encrypted copy in `backups/`. Neon's free plan only goes back 6 hours, so this is your real backup.

To restore, create a new Neon project and put its connection string in `.env.live` (keep the same `DATA_KEY`). Run `npm run live:restore -- backups/FILE.json`, then update `DATABASE_URL` on Netlify and deploy again.

## Free limits (checked December 2026)

- **Netlify:** 300 credits a month. Each live deploy uses 15, so avoid pushing many small changes. If credits run out, the site pauses until the next month.
- **Neon:** 1 GB of data and 100 compute hours a month. If the hours run out, the database pauses until the next month. Nothing is deleted.

## Later

- **Update the app:** `git add . && git commit -m "Update" && git push`
- **Forgotten password:** run `npm run live:admin` with the same username.
- **Problems:** check the function log for `app` on Netlify.
- `npm start` still runs a separate copy on your Mac with its own local data.
