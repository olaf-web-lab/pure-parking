"""抓取 TDX 縣市停車與電動車充電資料並儲存為 JSON。"""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import getpass
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, quote_plus, urlencode
from urllib.request import Request, urlopen


TOKEN_URL = (
    "https://tdx.transportdata.tw/auth/realms/TDXConnect/"
    "protocol/openid-connect/token"
)
API_BASE_URL = "https://tdx.transportdata.tw/api/basic/v1"
PAGE_SIZE = 1000
TIMEOUT_SECONDS = 30
MAX_RATE_LIMIT_RETRIES = 3
MAX_RETRY_AFTER_SECONDS = 60
CREDENTIAL_FILE_NAME = "tdx_credentials.dpapi"

CITIES = (
    "Taipei",
    "NewTaipei",
    "Taoyuan",
    "Taichung",
    "Tainan",
    "Kaohsiung",
    "Keelung",
    "Hsinchu",
    "HsinchuCounty",
    "MiaoliCounty",
    "ChanghuaCounty",
    "NantouCounty",
    "YunlinCounty",
    "ChiayiCounty",
    "Chiayi",
    "PingtungCounty",
    "YilanCounty",
    "HualienCounty",
    "TaitungCounty",
    "PenghuCounty",
    "KinmenCounty",
    "LienchiangCounty",
)

DATASETS: dict[str, tuple[str, tuple[str, ...], str, str]] = {
    "OffStreetCarParks": (
        "Parking/OffStreet/CarPark/City",
        (
            "Taipei",
            "Taoyuan",
            "Taichung",
            "Tainan",
            "Kaohsiung",
            "Keelung",
            "Hsinchu",
            "HsinchuCounty",
            "MiaoliCounty",
            "ChanghuaCounty",
            "NantouCounty",
            "YunlinCounty",
            "ChiayiCounty",
            "Chiayi",
            "PingtungCounty",
            "YilanCounty",
            "HualienCounty",
            "TaitungCounty",
            "KinmenCounty",
            "PenghuCounty",
            "LienchiangCounty",
        ),
        "CarParks",
        "offstreet-carparks.json",
    ),
    "OnStreetSegments": (
        "Parking/OnStreet/ParkingSegment/City",
        (
            "Taipei",
            "NewTaipei",
            "Taoyuan",
            "Taichung",
            "Tainan",
            "Kaohsiung",
            "HsinchuCounty",
            "ChanghuaCounty",
            "PingtungCounty",
            "HualienCounty",
            "PenghuCounty",
        ),
        "ParkingSegments",
        "onstreet-segments.json",
    ),
    "OnStreetSpots": (
        "Parking/OnStreet/ParkingSpot/City",
        (
            "Taipei",
            "NewTaipei",
            "Taichung",
            "Tainan",
            "Kaohsiung",
            "HsinchuCounty",
            "PingtungCounty",
            "HualienCounty",
        ),
        "ParkingSegmentSpots",
        "onstreet-spots.json",
    ),
    "EVStations": (
        "EV/Station/City",
        (
            "Taipei",
            "NewTaipei",
            "Taoyuan",
            "Taichung",
            "Tainan",
            "Kaohsiung",
            "Keelung",
            "Hsinchu",
            "HsinchuCounty",
            "MiaoliCounty",
            "ChanghuaCounty",
            "NantouCounty",
            "YunlinCounty",
            "ChiayiCounty",
            "Chiayi",
            "PingtungCounty",
            "YilanCounty",
            "HualienCounty",
            "TaitungCounty",
            "KinmenCounty",
            "PenghuCounty",
        ),
        "Stations",
        "ev-stations.json",
    ),
    "EVOperators": (
        "EV/Operator/City",
        (
            "Taipei",
            "NewTaipei",
            "Taoyuan",
            "Taichung",
            "Tainan",
            "Kaohsiung",
            "Keelung",
            "Hsinchu",
            "HsinchuCounty",
            "MiaoliCounty",
            "ChanghuaCounty",
            "NantouCounty",
            "YunlinCounty",
            "ChiayiCounty",
            "Chiayi",
            "PingtungCounty",
            "YilanCounty",
            "HualienCounty",
            "TaitungCounty",
            "KinmenCounty",
            "PenghuCounty",
        ),
        "Operators",
        "ev-operators.json",
    ),
    "EVConnectors": (
        "EV/Connector/City",
        (
            "Taipei",
            "NewTaipei",
            "Taoyuan",
            "Taichung",
            "Tainan",
            "Kaohsiung",
            "Keelung",
            "Hsinchu",
            "HsinchuCounty",
            "MiaoliCounty",
            "ChanghuaCounty",
            "NantouCounty",
            "YunlinCounty",
            "ChiayiCounty",
            "Chiayi",
            "PingtungCounty",
            "YilanCounty",
            "HualienCounty",
            "TaitungCounty",
            "KinmenCounty",
            "PenghuCounty",
        ),
        "Connectors",
        "ev-connectors.json",
    ),
}

MANIFEST_DATASET_KEYS = {
    "offstreet-carparks.json": "offstreetCarParks",
    "onstreet-segments.json": "onstreetSegments",
    "onstreet-spots.json": "onstreetSpots",
    "ev-stations.json": "evStations",
    "ev-operators.json": "evOperators",
    "ev-connectors.json": "evConnectors",
    "ev-Operator.json": "evOperators",
    "ev-Connector.json": "evConnectors",
}

COMMON_EV_DATASETS: dict[str, tuple[str, str, str]] = {
    "EVCommonStations": ("Station", "Stations", "ev-stations.json"),
    "EVCommonOperators": ("Operator", "Operators", "ev-Operator.json"),
    "EVCommonConnectors": ("Connector", "Connectors", "ev-Connector.json"),
}

COMMON_EV_ROUTES = (
    ("Freeway/ServiceArea", ()),
    ("Tourism", ()),
    ("Rail/Station", ("TRA", "TRTC", "TMRT")),
    ("Ship/Port", ("TIPC",)),
    ("Air/Airport", ("CAA", "TAC")),
)

ALL_DATASET_NAMES = (*DATASETS, *COMMON_EV_DATASETS)


def _dpapi_transform(data: bytes, *, protect: bool) -> bytes:
    """以目前 Windows 使用者的 DPAPI 加密或解密資料。"""
    if os.name != "nt":
        raise RuntimeError("DPAPI 憑證檔僅支援 Windows")

    import ctypes

    class DataBlob(ctypes.Structure):
        _fields_ = [
            ("size", ctypes.c_uint32),
            ("data", ctypes.POINTER(ctypes.c_ubyte)),
        ]

    crypt32 = ctypes.WinDLL("Crypt32.dll", use_last_error=True)
    kernel32 = ctypes.WinDLL("Kernel32.dll", use_last_error=True)
    input_buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    input_blob = DataBlob(
        len(data), ctypes.cast(input_buffer, ctypes.POINTER(ctypes.c_ubyte))
    )
    output_blob = DataBlob()
    flags = 0x1  # CRYPTPROTECT_UI_FORBIDDEN

    if protect:
        transform = crypt32.CryptProtectData
        transform.argtypes = [
            ctypes.POINTER(DataBlob),
            ctypes.c_wchar_p,
            ctypes.POINTER(DataBlob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(DataBlob),
        ]
        transform.restype = ctypes.c_int
        success = transform(
            ctypes.byref(input_blob),
            "TDX parking API credentials",
            None,
            None,
            None,
            flags,
            ctypes.byref(output_blob),
        )
    else:
        transform = crypt32.CryptUnprotectData
        transform.argtypes = [
            ctypes.POINTER(DataBlob),
            ctypes.POINTER(ctypes.c_wchar_p),
            ctypes.POINTER(DataBlob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(DataBlob),
        ]
        transform.restype = ctypes.c_int
        success = transform(
            ctypes.byref(input_blob),
            None,
            None,
            None,
            None,
            flags,
            ctypes.byref(output_blob),
        )

    if not success:
        raise RuntimeError(
            f"DPAPI 加解密失敗，Windows 錯誤碼 {ctypes.get_last_error()}"
        )

    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    try:
        return ctypes.string_at(output_blob.data, output_blob.size)
    finally:
        kernel32.LocalFree(output_blob.data)


def _credentials_file_path() -> Path:
    """取得目前 Windows 使用者的本機憑證檔路徑。"""
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        local_app_data = str(Path.home() / "AppData" / "Local")
    return Path(local_app_data) / "TDX" / CREDENTIAL_FILE_NAME


def _read_dpapi_credentials() -> tuple[str, str]:
    """解密並讀取目前 Windows 使用者的 TDX 憑證。"""
    credential_path = _credentials_file_path()
    if not credential_path.is_file():
        raise RuntimeError(
            "找不到 DPAPI 憑證檔；請先執行 --configure-credentials"
        )
    try:
        plaintext = _dpapi_transform(credential_path.read_bytes(), protect=False)
        credential_data = json.loads(plaintext.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        raise RuntimeError("DPAPI 憑證檔無法解密或格式無效") from None

    if not isinstance(credential_data, dict):
        raise RuntimeError("DPAPI 憑證檔格式無效")
    client_id = credential_data.get("client_id")
    client_secret = credential_data.get("client_secret")
    if not isinstance(client_id, str) or not isinstance(client_secret, str):
        raise RuntimeError("DPAPI 憑證檔缺少必要欄位")
    return client_id, client_secret


def _write_dpapi_credentials(client_id: str, client_secret: str) -> None:
    """以目前 Windows 使用者的 DPAPI 加密並儲存 TDX 憑證。"""
    plaintext = json.dumps(
        {"client_id": client_id, "client_secret": client_secret},
        ensure_ascii=False,
    ).encode("utf-8")
    encrypted = _dpapi_transform(plaintext, protect=True)
    credential_path = _credentials_file_path()
    credential_path.parent.mkdir(parents=True, exist_ok=True)

    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=credential_path.parent,
            prefix=".tdx-credentials-",
            suffix=".tmp",
            delete=False,
        ) as temporary_file:
            temporary_file.write(encrypted)
            temporary_path = Path(temporary_file.name)
        os.replace(temporary_path, credential_path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()


def get_credentials() -> tuple[str, str]:
    """優先使用完整的環境變數組合，否則讀取 DPAPI 憑證檔。"""
    client_id = os.environ.get("TDX_CLIENT_ID")
    client_secret = os.environ.get("TDX_CLIENT_SECRET")
    if client_id and client_secret:
        return client_id, client_secret
    if client_id or client_secret:
        raise RuntimeError(
            "TDX_CLIENT_ID 與 TDX_CLIENT_SECRET 必須同時設定，或一併移除"
        )
    return _read_dpapi_credentials()


def configure_credentials() -> None:
    """驗證並安全儲存 TDX 憑證。"""
    client_id = getpass.getpass("TDX Client ID（輸入隱藏）：").strip()
    client_secret = getpass.getpass("TDX Client Secret（輸入隱藏）：")
    if not client_id or not client_secret:
        raise RuntimeError("TDX Client ID 與 Client Secret 不可空白")

    get_access_token(client_id, client_secret)
    _write_dpapi_credentials(client_id, client_secret)
    print("TDX 憑證已驗證並以目前 Windows 使用者的 DPAPI 加密儲存。")


def _oauth_error_code(error: HTTPError) -> str | None:
    """只取 OAuth 錯誤代碼，避免輸出未驗證的伺服器回應內容。"""
    try:
        response_data = json.loads(error.read().decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None

    if not isinstance(response_data, dict):
        return None
    error_code = response_data.get("error")
    if (
        isinstance(error_code, str)
        and error_code.isascii()
        and error_code.replace("_", "").isalnum()
    ):
        return error_code
    return None


def _read_token_response(request: Request) -> dict:
    """送出權杖請求並驗證回應格式。"""
    try:
        with urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            token_data = json.loads(response.read().decode("utf-8"))
    except HTTPError:
        raise
    except URLError as exc:
        raise RuntimeError(f"連線 TDX 權杖服務失敗：{exc.reason}") from None
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise RuntimeError("TDX 權杖服務回傳無效 JSON") from None

    if not isinstance(token_data, dict):
        raise RuntimeError("TDX 權杖服務回應格式無效")
    return token_data


def _open_with_rate_limit_retry(request: Request):
    """依 TDX Retry-After 標頭有限次重試 HTTP 429。"""
    for attempt in range(MAX_RATE_LIMIT_RETRIES + 1):
        try:
            return urlopen(request, timeout=TIMEOUT_SECONDS)
        except HTTPError as exc:
            if exc.code != 429 or attempt == MAX_RATE_LIMIT_RETRIES:
                raise
            retry_after = exc.headers.get("Retry-After") if exc.headers else None
            if not retry_after or not retry_after.isascii() or not retry_after.isdigit():
                raise
            delay = int(retry_after)
            if delay > MAX_RETRY_AFTER_SECONDS:
                raise
            time.sleep(max(delay, 1))


def _token_http_error(error: HTTPError, error_code: str | None) -> RuntimeError:
    suffix = f" ({error_code})" if error_code else ""
    return RuntimeError(f"取得 TDX 權杖失敗，HTTP {error.code}{suffix}")


def get_access_token(client_id: str, client_secret: str) -> str:
    """以 TDX OAuth 2.0 Client Credentials 取得存取權杖。"""
    form_data = urlencode(
        {
            "grant_type": "client_credentials",
            "client_id": client_id,
            "client_secret": client_secret,
        }
    ).encode("utf-8")
    request = Request(
        TOKEN_URL,
        data=form_data,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        token_data = _read_token_response(request)
    except HTTPError as exc:
        error_code = _oauth_error_code(exc)
        if error_code != "invalid_client":
            raise _token_http_error(exc, error_code) from None

        encoded_credentials = (
            f"{quote_plus(client_id)}:{quote_plus(client_secret)}"
        ).encode("ascii")
        authorization = base64.b64encode(encoded_credentials).decode("ascii")
        basic_request = Request(
            TOKEN_URL,
            data=urlencode({"grant_type": "client_credentials"}).encode("utf-8"),
            headers={
                "Content-Type": "application/x-www-form-urlencoded",
                "Authorization": f"Basic {authorization}",
            },
            method="POST",
        )
        try:
            token_data = _read_token_response(basic_request)
        except HTTPError as basic_error:
            raise _token_http_error(
                basic_error, _oauth_error_code(basic_error)
            ) from None

    access_token = token_data.get("access_token")
    if not isinstance(access_token, str) or not access_token:
        raise RuntimeError("TDX 權杖回應缺少 access_token")
    return access_token


def fetch_dataset(
    access_token: str, dataset_name: str, city: str
) -> list[dict]:
    """逐頁取得指定資料集；縣市資料依官方支援清單驗證。"""
    try:
        dataset_path, supported_cities, record_key, _ = DATASETS[dataset_name]
    except KeyError:
        raise RuntimeError(f"不支援資料集：{dataset_name}") from None

    if city not in supported_cities:
        raise RuntimeError(f"{dataset_name} 未提供 {city} 縣市資料")
    return fetch_endpoint(
        access_token,
        dataset_name,
        f"{dataset_path}/{quote(city, safe='')}",
        record_key,
        city,
    )


def fetch_endpoint(
    access_token: str,
    dataset_name: str,
    endpoint_path: str,
    record_key: str,
    scope: str,
) -> list[dict]:
    """逐頁取得一個已知 TDX API 端點的資料。"""
    endpoint = f"{API_BASE_URL}/{endpoint_path}"
    records: list[dict] = []
    skip = 0
    previous_page: str | None = None

    while True:
        query = urlencode(
            {"$format": "JSON", "$top": PAGE_SIZE, "$skip": skip}
        )
        request = Request(
            f"{endpoint}?{query}",
            headers={
                "Authorization": f"Bearer {access_token}",
                "Accept": "application/json",
            },
        )
        try:
            with _open_with_rate_limit_retry(request) as response:
                page = json.loads(response.read().decode("utf-8"))
        except HTTPError as exc:
            raise RuntimeError(
                f"{dataset_name}/{scope} 查詢失敗，HTTP {exc.code}"
            ) from None
        except URLError as exc:
            raise RuntimeError(
                f"{dataset_name}/{scope} 連線失敗：{exc.reason}"
            ) from None
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise RuntimeError(
                f"{dataset_name}/{scope} 回傳無效 JSON"
            ) from None

        if not isinstance(page, dict):
            raise RuntimeError(f"{dataset_name}/{scope} 回應格式不是 JSON 物件")
        page_records = page.get(record_key)
        if not isinstance(page_records, list):
            raise RuntimeError(
                f"{dataset_name}/{scope} 回應缺少 {record_key} 陣列"
            )
        if not page_records:
            break

        page_signature = json.dumps(
            page_records, ensure_ascii=False, sort_keys=True
        )
        if page_signature == previous_page:
            raise RuntimeError(
                f"{dataset_name}/{scope} 分頁結果重複，已停止以避免重複寫入"
            )
        previous_page = page_signature
        if not all(isinstance(record, dict) for record in page_records):
            raise RuntimeError(f"{dataset_name}/{scope} 包含非物件資料")

        records.extend(page_records)
        if len(page_records) < PAGE_SIZE:
            break
        skip += PAGE_SIZE

    return records


def _common_ev_endpoints(category: str) -> tuple[tuple[str, str], ...]:
    """展開高速公路、觀光、軌道、港口及機場 EV API 路徑。"""
    endpoints = []
    for route, route_parameters in COMMON_EV_ROUTES:
        if not route_parameters:
            endpoints.append((route, f"EV/{category}/{route}"))
            continue
        for parameter_value in route_parameters:
            scope = f"{route}/{parameter_value}"
            endpoint_path = (
                f"EV/{category}/{route}/{quote(parameter_value, safe='')}"
            )
            endpoints.append((scope, endpoint_path))
    return tuple(endpoints)


def fetch_common_ev_dataset(
    access_token: str, dataset_name: str
) -> list[dict]:
    """合併指定跨域 EV 資料集的所有官方端點資料。"""
    try:
        category, record_key, _ = COMMON_EV_DATASETS[dataset_name]
    except KeyError:
        raise RuntimeError(f"不支援跨域資料集：{dataset_name}") from None

    records: list[dict] = []
    for scope, endpoint_path in _common_ev_endpoints(category):
        records.extend(
            fetch_endpoint(
                access_token,
                dataset_name,
                endpoint_path,
                record_key,
                scope,
            )
        )
    return records


def write_json(output_path: Path, value: object) -> bool:
    """內容不同時以 UTF-8 原子更新 JSON 檔案，回傳是否有更新。"""
    serialized = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode(
        "utf-8"
    )
    if output_path.is_file() and output_path.read_bytes() == serialized:
        return False

    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=output_path.parent,
            prefix=f".{output_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as temporary_file:
            temporary_file.write(serialized)
            temporary_path = Path(temporary_file.name)
        os.replace(temporary_path, output_path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()
    return True


def build_manifest(output_dir: Path) -> dict:
    """依資料檔案內容與最後寫入時間建立版本清單。"""
    cities: dict[str, dict[str, dict[str, str | int]]] = {}
    for city in CITIES:
        for _, supported_cities, _, filename in DATASETS.values():
            if city not in supported_cities:
                continue
            data_path = output_dir / city / filename
            if not data_path.is_file():
                continue

            try:
                records = json.loads(data_path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                raise RuntimeError(f"資料檔無法讀取或不是有效 JSON：{data_path}") from None
            if not isinstance(records, list) or not all(
                isinstance(record, dict) for record in records
            ):
                raise RuntimeError(f"資料檔格式不是 JSON 物件陣列：{data_path}")

            modified_at = datetime.fromtimestamp(
                data_path.stat().st_mtime, tz=timezone.utc
            ).isoformat(timespec="seconds").replace("+00:00", "Z")
            dataset_key = MANIFEST_DATASET_KEYS[filename]
            cities.setdefault(city, {})[dataset_key] = {
                "file": data_path.relative_to(output_dir).as_posix(),
                "recordCount": len(records),
                "downloadedAt": modified_at,
            }

    common: dict[str, dict[str, str | int | list[str]]] = {}
    for dataset_name, (category, _, filename) in COMMON_EV_DATASETS.items():
        data_path = output_dir / "common" / filename
        if not data_path.is_file():
            continue

        try:
            records = json.loads(data_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            raise RuntimeError(f"資料檔無法讀取或不是有效 JSON：{data_path}") from None
        if not isinstance(records, list) or not all(
            isinstance(record, dict) for record in records
        ):
            raise RuntimeError(f"資料檔格式不是 JSON 物件陣列：{data_path}")

        modified_at = datetime.fromtimestamp(
            data_path.stat().st_mtime, tz=timezone.utc
        ).isoformat(timespec="seconds").replace("+00:00", "Z")
        dataset_key = MANIFEST_DATASET_KEYS[filename]
        common[dataset_key] = {
            "file": data_path.relative_to(output_dir).as_posix(),
            "recordCount": len(records),
            "downloadedAt": modified_at,
            "sourceEndpoints": [
                f"/v1/{endpoint_path}"
                for _, endpoint_path in _common_ev_endpoints(category)
            ],
        }

    return {
        "schemaVersion": 1,
        "generatedAt": datetime.now(timezone.utc)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z"),
        "cities": cities,
        "common": common,
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="抓取 TDX 縣市停車及充電樁資料，分別輸出為 JSON 檔。"
    )
    parser.add_argument(
        "--cities",
        nargs="+",
        choices=CITIES,
        help="只抓取指定縣市；省略時抓取全部 22 個縣市。",
    )
    parser.add_argument(
        "--datasets",
        nargs="+",
        choices=ALL_DATASET_NAMES,
        help="只抓取指定資料集；省略時抓取所有縣市及跨域停車、充電資料。",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("public/data/tdx"),
        help="輸出根資料夾（預設：public/data/tdx）。",
    )
    parser.add_argument(
        "--configure-credentials",
        action="store_true",
        help="安全輸入、驗證並儲存 TDX 憑證。",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        if args.configure_credentials:
            configure_credentials()
            return 0

        client_id, client_secret = get_credentials()
        access_token = get_access_token(client_id, client_secret)
        requested_cities = args.cities or CITIES
        requested_datasets = args.datasets or ALL_DATASET_NAMES
        for dataset_name in requested_datasets:
            if dataset_name in COMMON_EV_DATASETS:
                _, _, filename = COMMON_EV_DATASETS[dataset_name]
                records = fetch_common_ev_dataset(access_token, dataset_name)
                output_path = args.output_dir / "common" / filename
                updated = write_json(output_path, records)
                result = "已更新" if updated else "內容未變更"
                print(f"{output_path}: {len(records)} 筆（{result}）")
                continue

            _, supported_cities, _, filename = DATASETS[dataset_name]
            for city in requested_cities:
                if city not in supported_cities:
                    if args.cities:
                        print(f"{dataset_name}/{city}: TDX 未提供此縣市資料，略過")
                    continue
                records = fetch_dataset(access_token, dataset_name, city)
                output_path = args.output_dir / city / filename
                updated = write_json(output_path, records)
                result = "已更新" if updated else "內容未變更"
                print(f"{output_path}: {len(records)} 筆（{result}）")
        write_json(args.output_dir / "manifest.json", build_manifest(args.output_dir))
    except (OSError, RuntimeError) as exc:
        print(f"錯誤：{exc}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
