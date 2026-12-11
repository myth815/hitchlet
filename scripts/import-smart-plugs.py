#!/usr/bin/env python3
"""Interactive one-shot import of Xiaomi plugs supported by this Controller. No local token export."""
import asyncio
import getpass
import http.client
import ipaddress
import json
import re
import subprocess
import sys
import uuid
from urllib.parse import urlsplit


def record(device, models=None):
    if models is not None and device.get("model") not in models:
        return None
    did = str(device.get("did", ""))
    if not re.fullmatch(r"[1-9]\d{0,9}", did) or int(did) > 0xFFFFFFFF:
        return None
    result = {"provider": "xiaomi", "deviceId": did}
    if device.get("name"):
        result["name"] = device["name"]
    try:
        result["address"] = str(ipaddress.IPv4Address(device.get("localip") or device.get("local_ip")))
    except ValueError:
        pass
    token = str(device.get("token") or "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{32}", token) and set(token.lower()) not in ({"0"}, {"f"}):
        result["token"] = token
    return result


async def from_cloud():
    from miservice import MiAccount, MiIOService

    async def otp(method):
        return getpass.getpass(f"{method} 验证码 ").strip()

    account = MiAccount(None, input("米家账号 ").strip(), getpass.getpass("米家密码 "), None, otp_callback=otp)
    return await MiIOService(account).device_list("full")


def from_keychain():
    did = input("设备 ID ").strip()
    token = subprocess.run(
        ["security", "find-generic-password", "-s", "xiaomi-smart-plug3-lan-token", "-a", did, "-w"],
        check=True, capture_output=True, text=True
    ).stdout.strip()
    return [{"did": did, "token": token}]


def main():
    url = urlsplit(input("Controller 地址 [http://127.0.0.1:14301] ").strip() or "http://127.0.0.1:14301")
    if not url.hostname or url.scheme not in ("http", "https"):
        raise ValueError()
    source = input("导入来源  1 米家  2 Mac 钥匙串 ").strip()
    if source not in ("1", "2"):
        return
    connection = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    path = url.path.rstrip("/") + "/v1/private-cloud/smart-plugs"
    auth = None
    models = None
    if source == "1":
        auth = getpass.getpass("Hitchlet 管理令牌 ")
        client = connection(url.hostname, url.port, timeout=45)
        try:
            client.request("GET", path, headers={"Authorization": "Bearer " + auth})
            response = client.getresponse()
            if response.status != 200:
                raise ValueError()
            provider = next(p for p in json.load(response)["providers"] if p["id"] == "xiaomi")
            models = set(provider["models"])
        finally:
            client.close()
    devices = asyncio.run(from_cloud()) if source == "1" else from_keychain()
    items = {item["deviceId"]: item for d in devices if (item := record(d, models))}
    if not items:
        print("没有找到兼容的插座。")
        return
    site = input("站点 [local] ").strip() or "local"
    for did, data in items.items():
        print(data.get("name", "小米插座"), did, data.get("address", "地址待发现"),
              "含令牌" if "token" in data else "无有效令牌")
        if input("登记到 "+url.netloc+" [y/N] ").strip().lower() != "y":
            continue
        auth = auth or getpass.getpass("Hitchlet 管理令牌 ").strip()
        client = connection(url.hostname, url.port, timeout=45)
        try:
            client.request("POST", path,
                           json.dumps(dict(data, siteId=site)).encode(),
                           {"Content-Type": "application/json", "Authorization": "Bearer " + auth,
                            "Idempotency-Key": str(uuid.uuid4())})
            response = client.getresponse()
            if response.status == 200:
                plug = next(p for p in json.load(response)["plugs"] if p["provider"] == "xiaomi" and p["deviceId"] == did)
                print("已登记", did, plug["status"])
            else:
                print("未导入", did, "HTTP", response.status)
        finally:
            client.close()


if __name__ == "__main__":
    try:
        main()
    except ModuleNotFoundError:
        sys.exit("米家导入需要支持 otp_callback 的 miservice。也可使用钥匙串或手动登记。")
    except (Exception, KeyboardInterrupt):
        sys.exit("导入已停止，请检查来源、授权及 Controller 地址。")
