"""将固定真值集逐票提交至真实 Linux API，单独核算拦截、查重和财务影响。"""
import json
import secrets
import sqlite3
import sys
from datetime import date
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from scripts.seed_demo import BATCHES, seed_batch


def main(folder: Path, output: Path):
    """先真实办结历史票；其余票按清单顺序提交，重复票必须命中活动池。"""
    assert not output.exists()
    batch = BATCHES / ("s16-matrix-" + secrets.token_hex(6))
    batch.mkdir(parents=True)
    password = secrets.token_urlsafe(24)
    with patch("scripts.seed_demo.read_demo_password", return_value=password):
        seed_batch(batch, date.today(), with_accounts=True)
    from app.main import app

    records = json.loads((folder / "expected.json").read_text(encoding="utf-8"))
    with TestClient(app) as client:
        def login(actor):
            """只向本批应用提交随机口令。"""
            result = client.post("/api/auth/login", json={"username": actor, "password": password})
            return {"X-CSRF-Token": result.raise_for_status().json()["csrf_token"]}

        def submit(name, review=None):
            """核对信息来自预制真值，不能覆盖服务端字段。"""
            data = {"mode": "direct"}
            if review:
                data["ocr_reviews"] = json.dumps([review])
            return client.post("/api/reimburse", headers=owner, files={"file": (name, (folder / name).read_bytes())}, data=data)

        owner = login("1001")
        history = submit("history.txt").raise_for_status().json()
        uri = "/api/requests/" + history["request_id"]
        assert client.post(uri + "/decide", headers=login("2001"), json={"action": "approve", "comment": "历史票核对"}).raise_for_status().json()["status"] == "approved"
        assert client.post(uri + "/pay", headers=login("3001"), json={}).raise_for_status().json()["status"] == "paid"
        owner = login("1001")
        for row in records:
            expected, name = row["expected"], row["file"]
            result = submit(name, row["truth"] if expected == "check" else None)
            if name == "other.bin":
                assert result.status_code == 400
                row.update(status=400, outcome="reject")
                continue
            data = result.raise_for_status().json()
            row.update(status=data["status"])
            if data["tickets"]:
                invoice = data["tickets"][0]["invoice_data"]
                actual = {k: invoice[k] for k in row["truth"]}
                actual["amount"] = f"{actual['amount']:.2f}"
                row.update(actual=actual, outcome="read" if actual == row["truth"] else "wrong")
            else:
                rejected = data["rejected"][0]
                assert not data["payment"] and data["status"] == "returned"
                row.update(outcome="duplicate" if rejected["category"] == "duplicate_invoice" else "reject",
                           field=rejected["field"], category=rejected["category"])
        assert client.get(uri).json()["status"] == "paid"

    integrity = {}
    for name in ("flowinvoice.db", "checkpoints.sqlite"):
        with sqlite3.connect((batch / name).as_uri() + "?mode=ro", uri=True) as db:
            integrity[name] = db.execute("PRAGMA integrity_check").fetchone()[0]
            assert integrity[name] == "ok" and not db.execute("PRAGMA foreign_key_check").fetchall()
            if name == "flowinvoice.db":
                assert db.execute("SELECT COUNT(*) FROM advance_reservations").fetchone()[0] == 0
                assert db.execute("SELECT COUNT(*) FROM approval_records WHERE decision='pay'").fetchone()[0] == 2
    failures = [r["file"] for r in records if r["outcome"] not in
                ({"read", "reject"} if r["expected"] == "check" else {r["expected"]})]
    report = dict(batch=batch.name, records=records, integrity=integrity, unsafe=failures)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(batch.name, len(records), integrity, failures)
    assert not failures


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
