# 好好找車位（ParkPulse TW）各縣市資料來源說明

本文件記錄「好好找車位」於全台 22 縣市所使用的路外停車場、路邊停車格、充電樁即時剩餘車位與共用輔助資料來源。

---

## 一、全台 22 縣市停車資料來源總覽

> 說明：所有縣市於路外停車場查詢時，皆會併行比對**國土測繪中心（NLSC）停車場地標**作為靜態補齊來源（若已有官方即時資料則以官方即時資料優先）。

| 區域 | 縣市 | 代碼 | 路外停車場來源 | 路邊停車格來源 | 充電樁即時餘位 | 備援來源 | App 直連 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 北部 | **台北市** | `Taipei` | 臺北市停車管理工程處「北市好停車」（即時） | 北市好停車即時路邊停車格（即時） | 北市好停車 `chargeStation`（即時） | TDX 靜態 JSON | 支援 |
| 北部 | **新北市** | `NewTaipei` | 新北市智慧停車 ATIS（即時） | 新北市智慧停車 ATIS 路邊格位含格位多邊形（即時） | 新北市 ATIS `AvailableElectric`（即時） | 新北市開放資料平台 / TDX 靜態 JSON | 支援 |
| 北部 | **基隆市** | `Keelung` | 基隆市交通資訊網即時剩餘車位（即時） | 暫無即時路邊格位 | TDX 靜態站點（啟用後端 TDX 憑證時可疊加即時） | TDX 靜態 JSON | 支援 |
| 北部 | **桃園市** | `Taoyuan` | 桃園輕鬆GO（即時） | 桃園輕鬆GO 路邊停車格與路邊區域（即時） | 桃園輕鬆GO `ChargingSpace`（註 1）＋ 後端 TDX 即時狀態 | `tcc.tycg.gov.tw` / TDX 靜態 JSON | 支援 |
| 北部 | **新竹市** | `Hsinchu` | 新竹通 HsinchuPass 停車資訊（即時） | 新竹通 HsinchuPass 路邊格位（即時） | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 北部 | **新竹縣** | `HsinchuCounty` | 新竹縣公有停車場資訊網（靜態，註 2） | 暫無即時路邊格位（TDX 靜態路段） | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 中部 | **苗栗縣** | `MiaoliCounty` | 苗栗通 APP 停車地圖 `miaoparking.jotangi.net`（靜態總位＋特殊車位） | 暫無即時路邊格位 | 苗栗通 `electric_car` 總格數＋TDX 靜態站點 | TDX 靜態 JSON / NLSC | 支援 |
| 中部 | **台中市** | `Taichung` | 臺中交通網 `motoretag`（即時） | 臺中交通網 `ATIS_TCC` 路邊車格（即時，結合 `motoretag` 車格類型） | 臺中交通網 `AvailableEv`（即時） | `motoretag` 路邊 API / TDX 靜態 JSON | 支援 |
| 中部 | **彰化縣** | `ChanghuaCounty` | 彰化縣停車資訊網（即時） | 彰化縣停車資訊網智慧車柱與路邊路段（即時） | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 中部 | **南投縣** | `NantouCounty` | 南投縣停車資訊網（靜態／即時混合） | 南投縣智慧停車格與路邊路段（即時＋靜態） | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 中部 | **雲林縣** | `YunlinCounty` | 雲林縣即時交通資訊網 `yltraffic.yunlin.gov.tw`（靜態總位＋費率） | 暫無即時路邊格位 | 雲林縣即時交通資訊網 `charge` 總格數＋TDX 靜態站點 | `parking.yunlin.gov.tw` / TDX 靜態 JSON / NLSC | 支援 |
| 南部 | **嘉義市** | `Chiayi` | 嘉義市停車資訊網（即時） | 暫無即時路邊格位 | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 南部 | **嘉義縣** | `ChiayiCounty` | 國土測繪中心 NLSC 停車場地標（靜態） | 暫無即時路邊格位 | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 南部 | **台南市** | `Tainan` | 台南好停 `parkweb`（即時，並以 `parkmap` 補齊費率與場站） | 台南好停智慧路邊（即時）＋ `parkmap` 路段與格位（即時） | 台南好停 `carGreen`（即時） | 臺南停車地圖 `parkmap` / TDX 靜態 JSON | 支援 |
| 南部 | **高雄市** | `Kaohsiung` | 高雄市公有停車場資訊網 `kpp`（即時） | 高雄市智慧路邊停車與路段（即時） | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 南部 | **屏東縣** | `PingtungCounty` | TDX 運輸資料流通服務（即時，無憑證時降級為 TDX 靜態 JSON） | TDX 路邊動態／靜態格位 | TDX 靜態站點（啟用 TDX 憑證時可疊加即時） | NLSC 停車場地標 | 經後端 / 本地靜態 |
| 東部 | **宜蘭縣** | `YilanCounty` | 宜蘭交通資訊網 ATIS（即時） | 宜蘭交通資訊網 ATIS 路邊停車格（靜態） | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 東部 | **花蓮縣** | `HualienCounty` | TDX 運輸資料流通服務（即時，無憑證時降級為 TDX 靜態 JSON） | TDX 路邊動態／靜態格位 | TDX 靜態站點（啟用 TDX 憑證時可疊加即時） | NLSC 停車場地標 | 經後端 / 本地靜態 |
| 東部 | **台東縣** | `TaitungCounty` | 臺東縣交通即時資訊網（即時） | 暫無即時路邊格位 | TDX 靜態站點 | TDX 靜態 JSON | 支援 |
| 離島 | **澎湖縣** | `PenghuCounty` | TDX 運輸資料流通服務（即時，無憑證時降級為 TDX 靜態 JSON） | TDX 路邊動態／靜態路段 | TDX 靜態站點 | NLSC 停車場地標 | 經後端 / 本地靜態 |
| 離島 | **金門縣** | `KinmenCounty` | TDX 運輸資料流通服務（即時，無憑證時降級為 TDX 靜態 JSON） | 暫無即時路邊格位 | TDX 靜態站點 | NLSC 停車場地標 | 經後端 / 本地靜態 |
| 離島 | **連江縣** | `LienchiangCounty` | 馬祖好停車（即時） | 暫無即時路邊格位 | — | TDX 靜態 JSON / NLSC | 支援 |

> **註 1（桃園市充電樁即時餘位）**：桃園輕鬆GO 公開介面目前回傳的 `ChargingSpace` / `ChargingSpaces` 欄位皆為 `0`。本系統已串接該欄位解析並保留後端 TDX `v1/EV/ConnectorLiveStatus/City/Taoyuan` 整合，待市府公開介面補齊數值或正式環境啟用 TDX 憑證後即可自動顯示即時充電剩餘車位。
>
> **註 2（新竹縣、屏東縣、花蓮縣外部來源評估）**：「大新竹好停車 APP」與「屏東GO好玩 APP」均為原生行動應用程式，未對外公開獨立停車場 API 端點；「花蓮交通e點通網站（`110traffic.hl.gov.tw`）」由海外雲端伺服器連線時全面逾時（推測有台灣 IP 存取限制）且未公開獨立 API 規格。故此三縣市維持既有穩定官方來源（新竹縣 `hcpark.hchg.gov.tw`；屏東縣與花蓮縣 TDX＋本地靜態資料＋NLSC）。

---

## 二、各縣市介接端點明細

### 北部地區

#### 台北市（`Taipei`）
- **主來源**：臺北市停車管理工程處（北市好停車）
  - 路外即時停車場：`https://itaipeiparking.pma.gov.taipei/w1/GetParks/{lon}/{lat}/car/1`
  - 路邊即時車格：`https://itaipeiparking.pma.gov.taipei/w1/GetParks/{lon}/{lat}/car/5`
- **特殊車位與充電樁**：解析 `chargeStation` / `chargeStationTotalNum`（充電樁即時與總格數）、`handicap_First`（身障）、`pregnancy_First`（婦幼）、`motorTotalNum` / `motorRemainderNum`（機車）、`largeMotorTotalNum` / `largeMotorRemainderNum`（重型機車）、`busTotalNum` / `busRemainderNum`（大客車）。

#### 新北市（`NewTaipei`）
- **主來源**：新北市智慧停車 ATIS（`https://www.ntpcparking.ntpc.gov.tw/smartParking_Task/ATIS`）
  - 路外即時停車場：`https://www.ntpcparking.ntpc.gov.tw/SmartParking_Task/api/ParkingAPI`
  - 路邊即時格位（含 TWD97 多邊形）：`https://www.ntpcparking.ntpc.gov.tw/SmartParking_Task/api/ParkingSectionAPI/{lng}/{lat}/{radius}`
- **特殊車位與充電樁**：解析 `AvailableElectric` / `TotalElectric`（充電樁即時與總格數）、`AvailableDisabled` / `TotalDisabled`（身障）、`AvailableWomen` / `TotalWomen`（婦幼）、`AvailableMotor` / `TotalMotor`（機車）、`AvailableHeavyMotor` / `TotalHeavyMotor`（重型機車）及 `Spaces` 車種陣列。
- **備援來源**：新北市政府資料開放平台
  - 路外靜態：`https://data.ntpc.gov.tw/api/datasets/b1464ef0-9c7c-4a6f-abf7-6bdf32847e68/json`
  - 路邊即時：`https://data.ntpc.gov.tw/api/datasets/54a507c4-c038-41b5-bf60-bbecb9d052c6/json`

#### 基隆市（`Keelung`）
- **主來源**：基隆市交通資訊網
  - 路外即時停車場：`https://e-traffic.klcg.gov.tw/cptapi/another/api/ParkingRemainingInfo?$format=json`

#### 桃園市（`Taoyuan`）
- **主來源**：桃園輕鬆GO（桃園市交通資訊網）
  - 路外即時停車場：`https://tcintgr.tycg.gov.tw/cptapi/Other/api/getRectangleParkingOutInfo`
  - 路外備援清單：`https://tcc.tycg.gov.tw/atisapi/DataJson/GetParkingOutList`
  - 路邊即時格位：`https://tcintgr.tycg.gov.tw/cptapi/Other/api/getRectangleParkingSpotInfo`
  - 路邊即時區域：`https://tcintgr.tycg.gov.tw/cptapi/Parking/api/ParkingRoadSideInfoArea?$format=json`
- **充電樁即時補強**：桃園輕鬆GO `ChargingSpace` 欄位＋後端 TDX `v1/EV/ConnectorLiveStatus/City/Taoyuan`。

#### 新竹市（`Hsinchu`）
- **主來源**：新竹通（HsinchuPass）停車資訊
  - 場站與地圖：`https://id.hccg.gov.tw/ParkingInfo/ParkingMap`
  - 五公里內即時車位：`https://id.hccg.gov.tw/ParkingInfo/GetParkingFiveKM`

#### 新竹縣（`HsinchuCounty`）
- **主來源**：新竹縣停車管理資訊網
  - 路外靜態停車場：`https://hcpark.hchg.gov.tw/web/Parking`

---

### 中部地區

#### 台中市（`Taichung`）
- **主來源**：臺中交通網
  - 路外停車場清單與狀態燈號：`https://motoretag.taichung.gov.tw/DataAPI/api/ParkingAPIV2`
  - 路外即時詳細資訊與充電樁：`https://motoretag.taichung.gov.tw/DataAPI/api/ParkingListAPIV2?id={ids}`
  - 路邊即時車格（主）：`https://e-traffic.taichung.gov.tw/ATIS_TCC/api/ParkingSectionAPI/{lng}/{lat}/{radius}`
  - 路邊即時車格與車格類型對照（補／備援）：`https://motoretag.taichung.gov.tw/DataAPI/api/ParkingStreetAPI`
- **特殊車位與充電樁**：解析 `AvailableEv` / `EvTotal` / `EVChargingRate`（充電樁即時與費率）、`AvailableMotor` / `TotalMotor`（機車），以及路邊身障、親子、卸貨車格類型。

#### 彰化縣（`ChanghuaCounty`）
- **主來源**：彰化縣停車資訊網
  - 路外即時停車場：`https://chpark.chcg.gov.tw/ParkingLocation/ParkingLotPost`
  - 路邊智慧停車設施：`https://chpark.chcg.gov.tw/ParkingLocation/SmartParkingFacilitiesPost`
  - 路邊停車路段：`https://chpark.chcg.gov.tw/ParkingLocation/RoadSideParkingPost`

#### 南投縣（`NantouCounty`）
- **主來源**：南投縣停車資訊網
  - 路外停車場：`https://parking.nantou.gov.tw/ParkingLocation/ParkingLotPost`
  - 路邊停車路段：`https://parking.nantou.gov.tw/ParkingLocation/RoadSideParkingPost`
  - 智慧路邊車格：`https://parking.nantou.gov.tw/ParkingLocation/SmartParkingFacilitiesPost`

#### 雲林縣（`YunlinCounty`）
- **主來源**：雲林縣即時交通資訊網（`https://yltraffic.yunlin.gov.tw/`）
  - 路外停車場清單與費率／車位數：`https://yltraffic.yunlin.gov.tw/backend/api/park`（解析 `s_car` 小型車位、`l_car` 大客車位、`fee` 費率）
  - 充電樁站點補強：`https://yltraffic.yunlin.gov.tw/backend/api/charge`（自動標註周邊停車場充電設施與充電格數）
- **備援來源**：雲林縣停車資訊網（`https://parking.yunlin.gov.tw/ParkingLocation/ParkingLotPost`）、TDX 靜態 JSON 與 NLSC 停車場地標。

#### 苗栗縣（`MiaoliCounty`）
- **主來源**：苗栗通 APP 停車地圖（`https://miaoparking.jotangi.net/parking_miaoli/map_parking.php`）
  - 解析內嵌 `parkingLots` 清單（124 筆含座標停車場），包含總車位（`car`）、身障（`car_handicap`）、婦幼（`women_children`）、電動車充電（`electric_car`）、機車（`motorcycle` / `motorcycle_handicap`）、開放時間與各式費率規則。
- **備援來源**：TDX 靜態 JSON（`public/data/tdx/MiaoliCounty/`）與 NLSC 停車場地標。

---

### 南部地區

#### 台南市（`Tainan`）
- **主來源**：台南好停
  - 路外即時與智慧路邊整合資料：`https://parkweb.tainan.gov.tw/api/parking.php?mode=0`（解析 `carGreen` 充電／綠能車位、`carDis` 身障、`carWoman` 婦幼、`moto` 機車、`largeCar` 大型車）
- **輔助與路邊明細來源**：臺南停車地圖
  - 路外場站補充與費率：`https://parkmap.tainan.gov.tw/api/parkings`
  - 路邊路段即時與線段：`https://parkmap.tainan.gov.tw/api/roads`
  - 路邊個別停車格：`https://parkmap.tainan.gov.tw/api/spaces`

#### 高雄市（`Kaohsiung`）
- **主來源**：高雄市公有停車場資訊網
  - 路外即時停車場：`https://kpp.tbkc.gov.tw/ParkingLocation/ParkingLotPost`
  - 路邊停車路段：`https://kpp.tbkc.gov.tw/ParkingLocation/RoadSideParkingPost`
  - 智慧路邊停車格：`https://kpp.tbkc.gov.tw/ParkingLocation/SmartParkingFacilitiesPost`

#### 嘉義市（`Chiayi`）
- **主來源**：嘉義市停車資訊網
  - 路外即時停車場：`https://iparking.chiayi.gov.tw/car/open`

#### 嘉義縣（`ChiayiCounty`）
- **主來源**：國土測繪中心 NLSC 停車場地標查詢（`https://maps.nlsc.gov.tw/T09/pro/landmarkquery.action`）＋ TDX 靜態 JSON。

#### 屏東縣（`PingtungCounty`）
- **主來源**：交通部 TDX 運輸資料流通服務（路外與路邊動態／靜態）
- **靜態備援**：TDX 靜態 JSON（`public/data/tdx/PingtungCounty/`）與 NLSC 停車場地標。

---

### 東部與離島地區

#### 宜蘭縣（`YilanCounty`）
- **主來源**：宜蘭縣交通資訊網 ATIS
  - 路外即時停車場：`https://tp.e-land.gov.tw/ATIS/api/ParkingAPI/GetNestDetailAll`
  - 路邊靜態格位：`https://tp.e-land.gov.tw/ATIS/other/map/ParkingStreet_List.json`

#### 台東縣（`TaitungCounty`）
- **主來源**：臺東縣交通即時資訊網
  - 路外即時停車場：`https://trafficweb.ttcpb.gov.tw/api/parking-lots`（及各場站明細端點）

#### 花蓮縣（`HualienCounty`）、澎湖縣（`PenghuCounty`）、金門縣（`KinmenCounty`）
- **主來源**：交通部 TDX 運輸資料流通服務（`https://tdx.transportdata.tw/api/basic/v1/Parking/...`）
- **靜態備援**：TDX 靜態 JSON（`public/data/tdx/{City}/`）與 NLSC 停車場地標。

#### 連江縣（`LienchiangCounty`）
- **主來源**：馬祖好停車
  - 停車場基本資料：`https://parking.matsu.gov.tw/apis/parking-lots/lots`
  - 即時剩餘車位：`https://parking.matsu.gov.tw/apis/parking-lots/availablespaces/0`

---

## 三、電動車充電站資料來源

1. **靜態充電站基本資料（全台 22 縣市＋共用檔）**
   - 來源：交通部 TDX 充電樁靜態資料（預先下載整理為各縣市與 `common` 共用 JSON，透過 `public/data/tdx/manifest.json` 搭配 GitHub Pages／本地快取載入）。
   - 包含站點清單（`ev-stations.json`）、營運商（`ev-operators.json`）、充電槍規格與功率（`ev-connectors.json`）。
2. **充電樁即時剩餘車位疊加**
   - 依座標與名稱自動比對並疊加以下即時來源：
     - **新北市**：新北市智慧停車 ATIS `AvailableElectric`
     - **台北市**：北市好停車 `chargeStation`
     - **台中市**：臺中交通網 `AvailableEv`
     - **台南市**：台南好停 `carGreen`
     - **桃園市及其他縣市**：桃園輕鬆GO `ChargingSpace`（若有值）與後端 TDX `https://tdx.transportdata.tw/api/basic/v1/EV/ConnectorLiveStatus/City/{city}`（需設定後端 TDX 憑證）。
3. **備援搜尋來源**
   - 若靜態充電站資料暫無法取得，後端會視設定降級至 TomTom Nearby Search API（`https://api.tomtom.com/search/2/nearbySearch/.json`）。

---

## 四、全台共用輔助服務

| 用途 | 服務提供方 | 端點 |
| --- | --- | --- |
| 路外停車場靜態補齊 | 內政部國土測繪中心（NLSC） | `https://maps.nlsc.gov.tw/T09/pro/landmarkquery.action` |
| 座標反查所屬縣市 | 內政部國土測繪中心（NLSC）＋內建 22 縣市邊界多邊形 | `https://api.nlsc.gov.tw/other/TownVillagePointQuery/{lng}/{lat}/4326` |
| 地圖底圖圖磚 | 國土測繪中心 WMTS（備援：CARTO Voyager / OpenStreetMap） | `https://wmts.nlsc.gov.tw/wmts/{layer}/default/GoogleMapsCompatible/{z}/{y}/{x}` |
| 地址／地標搜尋 | OpenStreetMap Nominatim | `https://nominatim.openstreetmap.org/search` |
| 駕車路線規劃 | OSRM Public Router | `https://router.project-osrm.org/route/v1/driving/...` |

---

## 五、網頁版與 Android App 連線架構差異

- **網頁版（Web / PWA）**：由 Express 後端（`server.ts`）代理呼叫各縣市 API、TDX API 與 NLSC，統一快取並避開瀏覽器 CORS 限制；靜態 TDX 停車與充電站 JSON 優先由前端快取載入。
- **Android App（Capacitor）**：透過原生 HTTP 模組（`src/lib/directParking.ts`）**直連各縣市政府公開 API** 取得即時路外、路邊與充電樁剩餘車位，大幅降低後端負擔；僅在需使用後端憑證（如 TDX 即時 API）或直連失敗時自動回退至雲端後端 API。
