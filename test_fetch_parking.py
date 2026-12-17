import contextlib
import io
import json
import os
import tempfile
import unittest
from email.message import Message
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from pathlib import Path
from unittest.mock import call, patch

import fetch_parking


class CredentialTests(unittest.TestCase):
    class Response:
        def __init__(self, value):
            self.value = value

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            import json

            return json.dumps(self.value).encode("utf-8")

    def test_invalid_client_retries_with_basic_auth(self):
        requests = []
        invalid_client = HTTPError(
            "https://example.test/token",
            400,
            "Bad Request",
            hdrs=None,
            fp=io.BytesIO(b'{"error":"invalid_client"}'),
        )

        def fake_urlopen(request, timeout):
            requests.append(request)
            if len(requests) == 1:
                raise invalid_client
            return self.Response({"access_token": "token"})

        with patch.object(fetch_parking, "urlopen", side_effect=fake_urlopen):
            access_token = fetch_parking.get_access_token("client-id", "secret")

        self.assertEqual(access_token, "token")
        self.assertEqual(len(requests), 2)
        self.assertTrue(requests[1].get_header("Authorization").startswith("Basic "))
        self.assertEqual(
            parse_qs(requests[1].data.decode("utf-8")),
            {"grant_type": ["client_credentials"]},
        )

    def test_oauth_error_code_is_extracted_without_description(self):
        error = HTTPError(
            "https://example.test/token",
            400,
            "Bad Request",
            hdrs=None,
            fp=io.BytesIO(
                b'{"error":"invalid_client","error_description":"do not print"}'
            ),
        )
        self.assertEqual(fetch_parking._oauth_error_code(error), "invalid_client")

    def test_complete_environment_pair_takes_precedence(self):
        with patch.dict(
            fetch_parking.os.environ,
            {"TDX_CLIENT_ID": "env-id", "TDX_CLIENT_SECRET": "env-secret"},
            clear=True,
        ), patch.object(
            fetch_parking, "_read_dpapi_credentials"
        ) as read_credentials:
            self.assertEqual(
                fetch_parking.get_credentials(), ("env-id", "env-secret")
            )
        read_credentials.assert_not_called()

    def test_dpapi_file_is_used_when_environment_is_empty(self):
        with patch.dict(fetch_parking.os.environ, {}, clear=True), patch.object(
            fetch_parking,
            "_read_dpapi_credentials",
            return_value=("stored-id", "stored-secret"),
        ) as read_credentials:
            self.assertEqual(
                fetch_parking.get_credentials(),
                ("stored-id", "stored-secret"),
            )
        read_credentials.assert_called_once_with()

    def test_partial_environment_pair_is_rejected(self):
        with patch.dict(
            fetch_parking.os.environ,
            {"TDX_CLIENT_ID": "env-id"},
            clear=True,
        ), patch.object(fetch_parking, "_read_dpapi_credentials") as read_credentials:
            with self.assertRaisesRegex(RuntimeError, "必須同時設定"):
                fetch_parking.get_credentials()
        read_credentials.assert_not_called()

    def test_credentials_are_saved_only_after_token_validation(self):
        with patch.object(
            fetch_parking.getpass, "getpass", side_effect=["client-id", "secret"]
        ), patch.object(fetch_parking, "get_access_token") as get_token, patch.object(
            fetch_parking, "_write_dpapi_credentials"
        ) as write_credentials, contextlib.redirect_stdout(io.StringIO()):
            fetch_parking.configure_credentials()

        get_token.assert_called_once_with("client-id", "secret")
        write_credentials.assert_called_once_with("client-id", "secret")

    def test_invalid_credentials_are_not_saved(self):
        with patch.object(
            fetch_parking.getpass, "getpass", side_effect=["client-id", "secret"]
        ), patch.object(
            fetch_parking,
            "get_access_token",
            side_effect=RuntimeError("token rejected"),
        ), patch.object(fetch_parking, "_write_dpapi_credentials") as write_credentials:
            with self.assertRaisesRegex(RuntimeError, "token rejected"):
                fetch_parking.configure_credentials()
        write_credentials.assert_not_called()

    @unittest.skipUnless(fetch_parking.os.name == "nt", "Windows DPAPI required")
    def test_dpapi_round_trip(self):
        plaintext = b"temporary test payload"
        encrypted = fetch_parking._dpapi_transform(plaintext, protect=True)
        self.assertNotEqual(encrypted, plaintext)
        self.assertEqual(
            fetch_parking._dpapi_transform(encrypted, protect=False),
            plaintext,
        )

    @unittest.skipUnless(fetch_parking.os.name == "nt", "Windows DPAPI required")
    def test_dpapi_file_round_trip_is_encrypted(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            path = Path(temporary_directory) / "tdx_credentials.dpapi"
            with patch.object(fetch_parking, "_credentials_file_path", return_value=path):
                fetch_parking._write_dpapi_credentials("test-id", "test-secret")
                stored_bytes = path.read_bytes()
                self.assertNotIn(b"test-secret", stored_bytes)
                self.assertEqual(
                    fetch_parking._read_dpapi_credentials(),
                    ("test-id", "test-secret"),
                )


class DatasetTests(unittest.TestCase):
    def test_write_json_skips_unchanged_content_and_preserves_timestamp(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            output_path = Path(temporary_directory) / "records.json"
            records = [{"id": "one"}]

            self.assertTrue(fetch_parking.write_json(output_path, records))
            os.utime(output_path, (1765900000, 1765900000))
            original_mtime = output_path.stat().st_mtime_ns

            self.assertFalse(fetch_parking.write_json(output_path, records))
            self.assertEqual(output_path.stat().st_mtime_ns, original_mtime)

            changed_records = [{"id": "two"}]
            self.assertTrue(fetch_parking.write_json(output_path, changed_records))
            self.assertEqual(
                json.loads(output_path.read_text(encoding="utf-8")),
                changed_records,
            )
            self.assertNotEqual(output_path.stat().st_mtime_ns, original_mtime)

    def test_write_json_replaces_invalid_existing_json(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            output_path = Path(temporary_directory) / "records.json"
            output_path.write_text("invalid", encoding="utf-8")

            self.assertTrue(fetch_parking.write_json(output_path, []))
            self.assertEqual(
                output_path.read_text(encoding="utf-8"),
                "[]\n",
            )

    def test_dataset_routes_match_tdx_openapi(self):
        requests = []
        cases = (
            (
                "OffStreetCarParks",
                "Taipei",
                "/api/basic/v1/Parking/OffStreet/CarPark/City/Taipei",
                "CarParks",
            ),
            (
                "OnStreetSegments",
                "NewTaipei",
                "/api/basic/v1/Parking/OnStreet/ParkingSegment/City/NewTaipei",
                "ParkingSegments",
            ),
            (
                "OnStreetSpots",
                "Taipei",
                "/api/basic/v1/Parking/OnStreet/ParkingSpot/City/Taipei",
                "ParkingSegmentSpots",
            ),
            (
                "EVStations",
                "Taipei",
                "/api/basic/v1/EV/Station/City/Taipei",
                "Stations",
            ),
            (
                "EVOperators",
                "NewTaipei",
                "/api/basic/v1/EV/Operator/City/NewTaipei",
                "Operators",
            ),
            (
                "EVConnectors",
                "Taipei",
                "/api/basic/v1/EV/Connector/City/Taipei",
                "Connectors",
            ),
        )

        def fake_urlopen(request, timeout):
            requests.append(request)
            path = urlsplit(request.full_url).path
            record_key = next(
                record_key for _, _, endpoint, record_key in cases
                if path == endpoint
            )
            return CredentialTests.Response({record_key: []})

        with patch.object(fetch_parking, "urlopen", side_effect=fake_urlopen):
            for dataset_name, city, _, _ in cases:
                self.assertEqual(
                    fetch_parking.fetch_dataset("token", dataset_name, city), []
                )

        self.assertEqual(
            [urlsplit(request.full_url).path for request in requests],
            [expected_path for _, _, expected_path, _ in cases],
        )

    def test_ev_connector_wrapped_records_are_extracted(self):
        response = {
            "Connectors": [{"ConnectorID": "connector-1"}],
        }
        with patch.object(
            fetch_parking,
            "urlopen",
            return_value=CredentialTests.Response(response),
        ):
            records = fetch_parking.fetch_dataset(
                "token", "EVConnectors", "Taipei"
            )

        self.assertEqual(records, [{"ConnectorID": "connector-1"}])

    def test_common_ev_endpoints_expand_all_official_scopes(self):
        endpoints = fetch_parking._common_ev_endpoints("Station")

        self.assertEqual(
            [endpoint for _, endpoint in endpoints],
            [
                "EV/Station/Freeway/ServiceArea",
                "EV/Station/Tourism",
                "EV/Station/Rail/Station/TRA",
                "EV/Station/Rail/Station/TRTC",
                "EV/Station/Rail/Station/TMRT",
                "EV/Station/Ship/Port/TIPC",
                "EV/Station/Air/Airport/CAA",
                "EV/Station/Air/Airport/TAC",
            ],
        )

    def test_common_ev_records_are_merged_from_wrapped_endpoint_responses(self):
        requests = []
        record_keys = {
            "Station": "Stations",
            "Operator": "Operators",
            "Connector": "Connectors",
        }

        def fake_urlopen(request, timeout):
            path = urlsplit(request.full_url).path
            requests.append(path)
            category = path.split("/EV/", 1)[1].split("/", 1)[0]
            return CredentialTests.Response(
                {record_keys[category]: [{"source": path}]}
            )

        with patch.object(fetch_parking, "urlopen", side_effect=fake_urlopen):
            records = fetch_parking.fetch_common_ev_dataset(
                "token", "EVCommonStations"
            )

        expected_endpoints = fetch_parking._common_ev_endpoints("Station")
        self.assertEqual(len(records), 8)
        self.assertEqual(
            requests,
            [
                f"/api/basic/v1/{endpoint}"
                for _, endpoint in expected_endpoints
            ],
        )
        self.assertEqual([record["source"] for record in records], requests)

    def test_wrapped_records_are_extracted_and_paginated(self):
        requests = []
        pages = iter(
            (
                {"CarParks": [{"CarParkID": "one"}]},
                {"CarParks": [{"CarParkID": "two"}]},
                {"CarParks": []},
            )
        )

        def fake_urlopen(request, timeout):
            requests.append(request)
            return CredentialTests.Response(next(pages))

        with patch.object(fetch_parking, "PAGE_SIZE", 1), patch.object(
            fetch_parking, "urlopen", side_effect=fake_urlopen
        ):
            records = fetch_parking.fetch_dataset(
                "token", "OffStreetCarParks", "Taipei"
            )

        self.assertEqual(records, [{"CarParkID": "one"}, {"CarParkID": "two"}])
        self.assertEqual(
            [
                parse_qs(urlsplit(request.full_url).query)["$skip"]
                for request in requests
            ],
            [["0"], ["1"], ["2"]],
        )

    def test_rate_limit_retry_obeys_retry_after(self):
        retry_headers = Message()
        retry_headers["Retry-After"] = "2"
        rate_limit = HTTPError(
            "https://example.test/data",
            429,
            "Too Many Requests",
            hdrs=retry_headers,
            fp=io.BytesIO(),
        )
        requests = []

        def fake_urlopen(request, timeout):
            requests.append(request)
            if len(requests) == 1:
                raise rate_limit
            return CredentialTests.Response({"ParkingSegments": []})

        with patch.object(fetch_parking, "urlopen", side_effect=fake_urlopen), patch.object(
            fetch_parking.time, "sleep"
        ) as sleep:
            records = fetch_parking.fetch_dataset(
                "token", "OnStreetSegments", "Taipei"
            )

        self.assertEqual(records, [])
        self.assertEqual(len(requests), 2)
        sleep.assert_called_once_with(2)

    def test_unsupported_city_is_rejected_before_request(self):
        with patch.object(fetch_parking, "urlopen") as urlopen:
            with self.assertRaisesRegex(RuntimeError, "未提供 NewTaipei"):
                fetch_parking.fetch_dataset(
                    "token", "OffStreetCarParks", "NewTaipei"
                )
        urlopen.assert_not_called()

    def test_ev_api_rejects_lienchiang_before_request(self):
        with patch.object(fetch_parking, "urlopen") as urlopen:
            with self.assertRaisesRegex(RuntimeError, "未提供 LienchiangCounty"):
                fetch_parking.fetch_dataset(
                    "token", "EVStations", "LienchiangCounty"
                )
        urlopen.assert_not_called()

    def test_selected_cities_write_requested_paths(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            with patch(
                "sys.argv",
                [
                    "fetch_parking.py",
                    "--cities",
                    "Taipei",
                    "NewTaipei",
                    "--output-dir",
                    temporary_directory,
                ],
            ), patch.object(
                fetch_parking, "get_credentials", return_value=("id", "secret")
            ), patch.object(
                fetch_parking, "get_access_token", return_value="token"
            ), patch.object(
                fetch_parking, "fetch_dataset", return_value=[]
            ) as fetch_dataset, patch.object(
                fetch_parking, "fetch_common_ev_dataset", return_value=[]
            ) as fetch_common_ev_dataset:
                self.assertEqual(fetch_parking.main(), 0)

            self.assertEqual(
                fetch_dataset.call_args_list,
                [
                    call("token", "OffStreetCarParks", "Taipei"),
                    call("token", "OnStreetSegments", "Taipei"),
                    call("token", "OnStreetSegments", "NewTaipei"),
                    call("token", "OnStreetSpots", "Taipei"),
                    call("token", "OnStreetSpots", "NewTaipei"),
                    call("token", "EVStations", "Taipei"),
                    call("token", "EVStations", "NewTaipei"),
                    call("token", "EVOperators", "Taipei"),
                    call("token", "EVOperators", "NewTaipei"),
                    call("token", "EVConnectors", "Taipei"),
                    call("token", "EVConnectors", "NewTaipei"),
                ],
            )
            self.assertEqual(
                fetch_common_ev_dataset.call_args_list,
                [
                    call("token", "EVCommonStations"),
                    call("token", "EVCommonOperators"),
                    call("token", "EVCommonConnectors"),
                ],
            )
            self.assertEqual(
                sorted(
                    path.relative_to(temporary_directory).as_posix()
                    for path in Path(temporary_directory).rglob("*.json")
                ),
                [
                    "NewTaipei/ev-connectors.json",
                    "NewTaipei/ev-operators.json",
                    "NewTaipei/ev-stations.json",
                    "NewTaipei/onstreet-segments.json",
                    "NewTaipei/onstreet-spots.json",
                    "Taipei/ev-connectors.json",
                    "Taipei/ev-operators.json",
                    "Taipei/ev-stations.json",
                    "Taipei/offstreet-carparks.json",
                    "Taipei/onstreet-segments.json",
                    "Taipei/onstreet-spots.json",
                    "common/ev-Connector.json",
                    "common/ev-Operator.json",
                    "common/ev-stations.json",
                    "manifest.json",
                ],
            )
            manifest_path = Path(temporary_directory) / "manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(
                manifest["cities"]["Taipei"]["offstreetCarParks"]["file"],
                "Taipei/offstreet-carparks.json",
            )
            self.assertEqual(
                manifest["cities"]["NewTaipei"]["onstreetSegments"]["recordCount"],
                0,
            )
            self.assertEqual(
                manifest["cities"]["Taipei"]["evConnectors"]["file"],
                "Taipei/ev-connectors.json",
            )
            self.assertEqual(
                manifest["common"]["evOperators"]["file"],
                "common/ev-Operator.json",
            )

    def test_selected_dataset_downloads_only_requested_dataset(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            with patch(
                "sys.argv",
                [
                    "fetch_parking.py",
                    "--cities",
                    "Taipei",
                    "--datasets",
                    "EVStations",
                    "--output-dir",
                    temporary_directory,
                ],
            ), patch.object(
                fetch_parking, "get_credentials", return_value=("id", "secret")
            ), patch.object(
                fetch_parking, "get_access_token", return_value="token"
            ), patch.object(
                fetch_parking, "fetch_dataset", return_value=[]
            ) as fetch_dataset:
                self.assertEqual(fetch_parking.main(), 0)

            fetch_dataset.assert_called_once_with("token", "EVStations", "Taipei")
            self.assertTrue(
                (Path(temporary_directory) / "Taipei" / "ev-stations.json").is_file()
            )

    def test_selected_common_dataset_writes_to_common_directory(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            with patch(
                "sys.argv",
                [
                    "fetch_parking.py",
                    "--cities",
                    "Taipei",
                    "--datasets",
                    "EVCommonStations",
                    "--output-dir",
                    temporary_directory,
                ],
            ), patch.object(
                fetch_parking, "get_credentials", return_value=("id", "secret")
            ), patch.object(
                fetch_parking, "get_access_token", return_value="token"
            ), patch.object(
                fetch_parking, "fetch_common_ev_dataset", return_value=[]
            ) as fetch_common_ev_dataset, patch.object(
                fetch_parking, "fetch_dataset"
            ) as fetch_dataset:
                self.assertEqual(fetch_parking.main(), 0)

            fetch_common_ev_dataset.assert_called_once_with(
                "token", "EVCommonStations"
            )
            fetch_dataset.assert_not_called()
            self.assertTrue(
                (
                    Path(temporary_directory)
                    / "common"
                    / "ev-stations.json"
                ).is_file()
            )

    def test_manifest_records_paths_counts_and_file_timestamps(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            output_dir = Path(temporary_directory)
            data_path = output_dir / "Taipei" / "onstreet-spots.json"
            fetch_parking.write_json(
                data_path,
                [{"ParkingSpotID": "one"}, {"ParkingSpotID": "two"}],
            )
            os.utime(data_path, (1765900000, 1765900000))
            common_path = output_dir / "common" / "ev-Operator.json"
            fetch_parking.write_json(
                common_path,
                [{"OperatorID": "operator-one"}],
            )
            os.utime(common_path, (1765900000, 1765900000))

            manifest = fetch_parking.build_manifest(output_dir)

        self.assertEqual(manifest["schemaVersion"], 1)
        self.assertTrue(manifest["generatedAt"].endswith("Z"))
        self.assertEqual(
            manifest["cities"]["Taipei"]["onstreetSpots"],
            {
                "file": "Taipei/onstreet-spots.json",
                "recordCount": 2,
                "downloadedAt": "2025-12-16T15:46:40Z",
            },
        )
        self.assertEqual(
            manifest["common"]["evOperators"],
            {
                "file": "common/ev-Operator.json",
                "recordCount": 1,
                "downloadedAt": "2025-12-16T15:46:40Z",
                "sourceEndpoints": [
                    "/v1/EV/Operator/Freeway/ServiceArea",
                    "/v1/EV/Operator/Tourism",
                    "/v1/EV/Operator/Rail/Station/TRA",
                    "/v1/EV/Operator/Rail/Station/TRTC",
                    "/v1/EV/Operator/Rail/Station/TMRT",
                    "/v1/EV/Operator/Ship/Port/TIPC",
                    "/v1/EV/Operator/Air/Airport/CAA",
                    "/v1/EV/Operator/Air/Airport/TAC",
                ],
            },
        )

    def test_manifest_rejects_invalid_dataset_json(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            data_path = Path(temporary_directory) / "Taipei" / "onstreet-spots.json"
            data_path.parent.mkdir(parents=True)
            data_path.write_text('{"not":"an array"}', encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "不是 JSON 物件陣列"):
                fetch_parking.build_manifest(Path(temporary_directory))


if __name__ == "__main__":
    unittest.main()
