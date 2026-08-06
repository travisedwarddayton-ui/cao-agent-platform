import os, sys
sys.path.insert(0, "/mnt/projects/dev/cao-agent-platform/workers/winin-citrix/src")
from winin_worker.storefront_rpa import StoreFrontConfig, PlaywrightDriver
OUT = "/tmp/winin-ops/winin_launch.ica"
cfg = StoreFrontConfig.from_env()
d = PlaywrightDriver(cfg=cfg); d.open()
try:
    d.goto(cfg.target_url)
    if d.login_form_visible(60000):
        d.fill_credentials(cfg.username, cfg.password); d.submit_login()
        d.wait_password_cleared(90000)
    d.dismiss_not_now()
    p = d._page
    p.wait_for_timeout(8000)
    loc = p.locator("text=PR-ST-IWCS").first
    print("tile count:", p.locator("text=PR-ST-IWCS").count())
    with p.expect_download(timeout=90000) as dl:
        loc.click(force=True, timeout=30000)
        try:
            p.wait_for_selector("text=Open", timeout=8000).click()
        except Exception:
            pass
    path = dl.value.path()
    data = open(path, "rb").read()
    # OUT lives under /tmp, which does not survive a reboot and which
    # systemd-tmpfiles ages out from under a long-lived session. Without this the
    # write raises FileNotFoundError AFTER StoreFront auth has already succeeded,
    # so recover_session.sh reports "no .ica captured -- StoreFront problem" and
    # burns a re-warm attempt against a store that was never at fault. Observed
    # 2026-08-06: the hard reset cleared /tmp/winin-ops and every warmkeeper tick
    # failed here for 15 minutes while the monitor blamed StoreFront, holding
    # reconcile at "session not warm" the whole time.
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    open(OUT, "wb").write(data)
    print(f"ICA_BYTES={len(data)} head={data[:40]!r}")
finally:
    d.close()
