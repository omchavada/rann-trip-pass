# Alternative: deploying on your own Ubuntu server

Not needed if you use Netlify (see DEPLOY.md in the main folder).

You need an Ubuntu 24.04 server (1 GB RAM is enough) and a domain. Replace `booking.example.com` and `SERVER_IP` everywhere.

Run only **one** copy of the app. It keeps its data in files, so it won't work on Vercel or similar hosts.

## 1. Before you start

- Put your real phone number in `settings.json`.
- Check `chargeLabels` and `fees` in `settings.json`.
- In your domain's DNS, add an **A record** pointing `booking` to `SERVER_IP`.

## 2. Prepare the server

Log in with `ssh root@SERVER_IP`, then:

```bash
apt update && apt upgrade -y
apt install -y rsync curl ufw unattended-upgrades
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable

# Node.js 24 LTS
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt install -y nodejs

# Caddy (HTTPS)
apt install -y debian-keyring debian-archive-keyring apt-transport-https gnupg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy

useradd --system --home /var/lib/rann --shell /usr/sbin/nologin rann
mkdir -p /opt/rann
```

Use SSH keys instead of a root password if your provider offers it.

## 3. Copy the app (run on your Mac)

```bash
cd ~/coding/project/rann-trip-pass
rsync -rtv --exclude node_modules --exclude data --exclude .claude --exclude backup-before-security ./ root@SERVER_IP:/opt/rann/
```

This leaves out `data/` on purpose. The live site starts with no bookings and none of the old passwords.

## 4. Create the encryption key (on the server)

```bash
cd /opt/rann && npm ci --omit=dev
[ -e /etc/rann.env ] || (umask 077; echo "DATA_KEY=$(openssl rand -hex 32)" > /etc/rann.env)
cat /etc/rann.env
```

**Save that key in your password manager now.** Without it, your bookings and backups cannot be opened. Never change it while you have data, and never paste it into a chat.

## 5. Create the first admin, then start

```bash
install -d -o rann -g rann -m 700 /var/lib/rann
sudo -u rann env DATA_DIR=/var/lib/rann node /opt/rann/scripts/create-admin.js

cp /opt/rann/deploy/rann.service /opt/rann/deploy/rann-backup.service /opt/rann/deploy/rann-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now rann rann-backup.timer

cp /opt/rann/deploy/Caddyfile /etc/caddy/Caddyfile
nano /etc/caddy/Caddyfile      # put in your domain
systemctl reload caddy
```

Open `https://booking.example.com`, sign in, and add staff under **User Manage**.

## 6. Check it

```bash
systemctl status rann --no-pager
curl -I https://booking.example.com/login          # 200, with Strict-Transport-Security
curl -I https://booking.example.com/setup          # 404
systemctl start rann-backup && ls -l /var/backups/rann
head -c 60 /var/lib/rann/passes.json               # after the first booking: shows "enc"
```

From your Mac, `curl -m 5 http://SERVER_IP:3000` must fail.

## Backups

The server makes a backup every night and keeps 30 days. **If the server is lost, those are lost too**, so copy them to your Mac every week:

```bash
mkdir -p ~/rann-backups && rsync -rtv root@SERVER_IP:/var/backups/rann/ ~/rann-backups/
```

To restore:

```bash
systemctl stop rann
mv /var/lib/rann /var/lib/rann.old
install -d -o rann -g rann -m 700 /var/lib/rann
tar -xzf /var/backups/rann/FILE.tar.gz -C /var/lib/rann
chown -R rann:rann /var/lib/rann
systemctl start rann
```

## Later

- **Update the app:** repeat step 3, then on the server run `cd /opt/rann && npm ci --omit=dev && systemctl restart rann`.
- **Forgotten password:** run the `create-admin.js` command from step 5 with the same username.
- **Logs:** `journalctl -u rann -n 50`
- **Old bookings:** delete customer records you no longer need. The less you keep, the less can leak.
