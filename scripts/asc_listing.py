"""App Store Connect helper for the iOS listing (run by .github/workflows/asc-listing.yml).

MODE=status  prints what the 1.0 version still needs (read only).
MODE=upload  also uploads the screenshots in mobile/app-store/ and the in-app purchase
             review screenshot, if they are missing. It never submits for review.
"""
import hashlib, json, os, time, urllib.request, urllib.error
import jwt  # PyJWT

APP_ID = "6848710553"
IAP_PRODUCT = "gamenightplus_lifetime"
ASSETS = os.path.join(os.path.dirname(__file__), "..", "mobile", "app-store")
SHOTS = [f"screenshot-{i}.png" for i in range(1, 6)]
IAP_SHOT = "iap-review-screenshot.png"
REVIEW_NOTES = ("No login is needed. To try it: tap New Game, add a few player names, tap Create Game, pick your name, "
                "then tap SCORE next to any player and tap a few tiles. Other phones can join with the 4-letter code shown.\n\n"
                "Game Night+ (gamenightplus_lifetime, non-consumable) is in the menu (top right) > Upgrade to Game Night+. "
                "Restore purchases is on the same screen. Free features (unlimited games and players) are never locked.")
API = "https://api.appstoreconnect.apple.com"

def token():
    now = int(time.time())
    return jwt.encode({"iss": os.environ["ASC_ISSUER_ID"], "iat": now, "exp": now + 1100, "aud": "appstoreconnect-v1"},
                      os.environ["ASC_KEY_P8"], algorithm="ES256", headers={"kid": os.environ["ASC_KEY_ID"]})

TOKEN = token()

def call(method, path, body=None):
    req = urllib.request.Request(path if path.startswith("http") else API + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            txt = r.read()
            return json.loads(txt) if txt else {}
    except urllib.error.HTTPError as e:
        print(f"!! {method} {path} -> {e.code}: {e.read().decode()[:800]}")
        raise

def upload_ops(ops, data):
    for op in ops:
        chunk = data[op["offset"]:op["offset"] + op["length"]]
        req = urllib.request.Request(op["url"], method=op["method"], data=chunk,
                                     headers={h["name"]: h["value"] for h in op.get("requestHeaders", [])})
        urllib.request.urlopen(req).read()

def upload_asset(path, rel_name, rel_type, rel_id, res_type, fname):
    data = open(os.path.join(ASSETS, fname), "rb").read()
    d = call("POST", path, {"data": {"type": res_type, "attributes": {"fileName": fname, "fileSize": len(data)},
             "relationships": {rel_name: {"data": {"type": rel_type, "id": rel_id}}}}})["data"]
    upload_ops(d["attributes"]["uploadOperations"], data)
    call("PATCH", f"{path}/{d['id']}", {"data": {"type": res_type, "id": d["id"],
         "attributes": {"uploaded": True, "sourceFileChecksum": hashlib.md5(data).hexdigest()}}})
    print(f"uploaded {fname}")

def safe(fn, default=None):
    try:
        return fn()
    except Exception:
        return default

def main():
    mode = os.environ.get("MODE", "status")
    vers = call("GET", f"/v1/apps/{APP_ID}/appStoreVersions?filter[platform]=IOS&limit=5")["data"]
    v = next(x for x in vers if x["attributes"]["versionString"] == "1.0")
    print("version 1.0 state:", v["attributes"].get("appVersionState") or v["attributes"].get("appStoreState"))
    b = safe(lambda: call("GET", f"/v1/appStoreVersions/{v['id']}/build")["data"])
    print("build attached:", b and b["attributes"]["version"])
    try:
        rd = call("GET", f"/v1/appStoreVersions/{v['id']}/appStoreReviewDetail").get("data")
    except Exception:
        rd = None
    print("review detail found:", bool(rd))
    if rd:
        a = rd["attributes"]
        print("review contact name:", bool(a.get("contactFirstName")), "| phone:", bool(a.get("contactPhone")),
              "| email:", bool(a.get("contactEmail")), "| demo account required:", a.get("demoAccountRequired"))
    locs = call("GET", f"/v1/appStoreVersions/{v['id']}/appStoreVersionLocalizations")["data"]
    loc = next(l for l in locs if l["attributes"]["locale"] == "en-US")
    la = loc["attributes"]
    print("listing text:", {k: len(la.get(k) or "") for k in ("description", "keywords", "promotionalText", "supportUrl", "marketingUrl")})
    sets = call("GET", f"/v1/appStoreVersionLocalizations/{loc['id']}/appScreenshotSets?include=appScreenshots")
    have = {s["attributes"]["screenshotDisplayType"]: (s["id"], len(s["relationships"]["appScreenshots"]["data"]))
            for s in sets["data"]}
    print("screenshot sets:", {k: n for k, (i, n) in have.items()} or "none")
    infos = call("GET", f"/v1/apps/{APP_ID}/appInfos")["data"]
    for info in infos:
        ia = info["attributes"]
        print("appInfo:", ia.get("state") or ia.get("appStoreState"), "| age rating:", ia.get("appStoreAgeRating"))
        pc = safe(lambda: call("GET", f"/v1/appInfos/{info['id']}/primaryCategory").get("data"))
        print("primary category:", pc and pc["id"])
        for il in safe(lambda: call("GET", f"/v1/appInfos/{info['id']}/appInfoLocalizations")["data"], []):
            x = il["attributes"]
            print("appInfo loc:", x.get("locale"), "| subtitle:", bool(x.get("subtitle")), "| privacy url:", bool(x.get("privacyPolicyUrl")))
    iaps = call("GET", f"/v1/apps/{APP_ID}/inAppPurchasesV2?limit=20")["data"]
    iap = next(i for i in iaps if i["attributes"]["productId"] == IAP_PRODUCT)
    print("IAP state:", iap["attributes"].get("state"), "| review note:", bool(iap["attributes"].get("reviewNote")))
    for loc_iap in safe(lambda: call("GET", f"/v2/inAppPurchases/{iap['id']}/inAppPurchaseLocalizations")["data"], []):
        print("IAP localization:", loc_iap["attributes"].get("locale"), loc_iap["attributes"].get("state"))
    print("IAP price schedule:", bool(safe(lambda: call("GET", f"/v2/inAppPurchases/{iap['id']}/iapPriceSchedule").get("data"))))
    shot = safe(lambda: call("GET", f"/v2/inAppPurchases/{iap['id']}/appStoreReviewScreenshot").get("data"))
    print("IAP review screenshot:", "yes" if shot else "no")
    for st in sets["data"]:
        for sid in [x["id"] for x in st["relationships"]["appScreenshots"]["data"]]:
            a = call("GET", f"/v1/appScreenshots/{sid}")["data"]["attributes"]
            print("screenshot", a.get("fileName"), (a.get("assetDeliveryState") or {}).get("state"))
    if mode != "upload":
        return
    dtype = "APP_IPHONE_67"
    set_id, n = have.get(dtype, (None, 0))
    if n == 0:
        if not set_id:
            set_id = call("POST", "/v1/appScreenshotSets", {"data": {"type": "appScreenshotSets",
                          "attributes": {"screenshotDisplayType": dtype},
                          "relationships": {"appStoreVersionLocalization": {"data": {"type": "appStoreVersionLocalizations", "id": loc["id"]}}}}})["data"]["id"]
        for f in SHOTS:
            upload_asset("/v1/appScreenshots", "appScreenshotSet", "appScreenshotSets", set_id, "appScreenshots", f)
    else:
        print("screenshots already there, skipped")
    if not shot:
        upload_asset("/v1/inAppPurchaseAppStoreReviewScreenshots", "inAppPurchaseV2", "inAppPurchases", iap["id"],
                     "inAppPurchaseAppStoreReviewScreenshots", IAP_SHOT)
    print("done")

if __name__ == "__main__":
    main()
