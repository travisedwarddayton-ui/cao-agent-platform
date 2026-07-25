# Encrypted credential backup (git-safe)

`creds.enc` is the Fernet-encrypted winin/IWCS credential store — the same blob
as `/etc/winin-worker/creds.enc`. It is **ciphertext and useless without the
master key**, so it is safe to commit and push. It holds 9 secrets: the FortiGate
VPN, Citrix StoreFront, the IWCS app login, and the sidecar token.

## NEVER commit these (they are gitignored / kept off-repo on purpose)
- **`master.key`** — the Fernet key. Lives ONLY at `/etc/winin-worker/master.key`
  and in your password manager. Without it this file cannot be decrypted. If git
  ever holds the key, the encryption is worthless.
- **Plaintext `.env`** (`workers/winin-citrix/.env`) — gitignored.
- **`secrets/winin_vpn_password`** — gitignored.

The human-readable fallback is the `winin_credentials.md` memory (local, not git).

## Restore on a fresh box
```sh
sudo install -m 0600 workers/winin-citrix/vault/creds.enc /etc/winin-worker/creds.enc
# put your backed-up master.key at /etc/winin-worker/master.key (chmod 0600)
python -m winin_worker.secrets_store verify   # confirms it decrypts
```

## Refresh this backup after rotating any credential
```sh
python -m winin_worker.secrets_store encrypt --from .env   # rewrites /etc/winin-worker/creds.enc
cp /etc/winin-worker/creds.enc workers/winin-citrix/vault/creds.enc
git add workers/winin-citrix/vault/creds.enc && git commit -m "winin: refresh encrypted creds backup"
```
