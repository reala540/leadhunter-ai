"""Telegram notifications from the background jobs (GitHub Actions). Needs the TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID
repository secrets; without them nothing is sent. A failure never stops a job."""
from __future__ import annotations

import json
import os
import urllib.request


def telegram(text: str) -> bool:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat:
        return False
    try:
        request = urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage", method="POST",
                                         data=json.dumps({"chat_id": chat, "text": text[:4000], "disable_web_page_preview": True}).encode(),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status == 200
    except Exception as error:  # noqa: BLE001
        print(f"Telegram notification failed: {str(error)[:120]}", flush=True)
        return False
