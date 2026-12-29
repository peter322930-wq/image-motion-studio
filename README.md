# 圖片序列動畫工作室（image-motion-studio）

線上版：[wujiegames.com/motion](https://wujiegames.com/motion/)

把一串圖片排好順序、對齊，用 AI 補上中間的畫面，做成順暢的動畫，輸出 MP4、WebM、GIF 或 PNG 序列。

一串角色動作的圖（AI 生的、手畫的、連拍的）想接成動畫，很多工具不是要上傳圖片、就是要付費用雲端 AI。
這個工具**全部在你自己的瀏覽器裡跑**：圖片不會上傳，AI 補幀也是在你的電腦上算，不呼叫任何遠端 AI，不用登入。

我不會寫程式，這是用 vibe coding 做的（我講要什麼、AI 寫，我自己測、自己改方向）。

## 畫面

不補幀（預設）：只把原本的圖片排好順序播放，載入範例就是這樣，10 張原圖。

![不補幀：10 張原圖排好順序](docs/example_no_interp.png)

開啟智慧補幀：每兩張中間用 AI 補畫面，時間軸上藍色虛線框的就是補出來的。

![AI 補幀：原圖之間多了補出來的畫面](docs/example_ai_interp.png)

## 能做什麼

- 匯入一串圖片：檔名排序、時間排序、相似度排序、姿勢排序（照人物動作），也可以在時間軸上拖曳
- 對齊：內容置中、腳底對齊、特徵點對齊（修正鏡頭晃動）
- 智慧補幀（預設關，要先勾工具列的「開啟智慧補幀」）：每兩張中間補 1／3／7 張
  - AI 補幀（RIFE v4.9）：有顯示卡（WebGPU）幾秒就好，沒有的話用 CPU（很慢）
  - 光流補幀（OpenCV）：備用
  - 動作差太多、AI 追不到的段落會標紅框，不會假裝成功
- 洋蔥皮、預覽、比較（暫時不看補出來的幀）
- 輸出 MP4、WebM、GIF、PNG 序列（ZIP）
- 專案自動存在瀏覽器（IndexedDB）
- 介面五種語言：繁中、簡中、英文、日文、韓文

補幀是照畫面裡東西的移動方向算出新的中間畫面，不是淡入淡出。但它也有極限：動作跨度太大、東西被擋住（例如頭髮滑過椅背後面）的地方會糊或變形。細線畫的火柴人這種、每格四肢動很大的圖，補出來常常比原圖還怪，所以預設只照順序播放原圖，想補再自己打開。

## 本機執行

1. 下載 AI 模型和引擎（約 80MB，只要一次，Node 18 以上）：

   ```
   node tools/fetch_vendor.mjs
   ```

   每個檔都會核對 SHA-256，跟我們測試的版本一模一樣才會留下。不下載也能用，只是 AI 補幀、光流、姿勢排序、特徵點對齊會不能用。

2. 開一個本機網頁伺服器（用到 ES 模組和 Web Worker，直接雙擊 html 不行）：

   ```
   python -m http.server 8000
   ```

   打開 http://localhost:8000/ 。網址後面加 `?lang=en`／`ja`／`ko`／`zh-Hans` 可以切語言。

3. 測試：`node tests/test_core.mjs`（排序、時間軸、路徑、姿勢距離這些純邏輯）

## 資料夾

```
index.html         頁面
src/
  main.js          介面、時間軸、操作
  core/            排序、時間軸、特徵、路徑求解、姿勢、對齊、專案儲存
  engines/         補幀引擎：rife*（AI）、flow*（光流），都在背景執行緒跑
  export/          輸出 MP4／WebM／GIF／PNG
  lang/            工具內文的翻譯（用繁中原文當鑰匙）
css/               樣式
lib/               共用小工具、Mediabunny、fflate
vendor/            第三方大檔（tools/fetch_vendor.mjs 下載，repo 裡只有授權檔）
tools/fetch_vendor.mjs
tests/test_core.mjs
```

## 授權

PolyForm Noncommercial 1.0.0，不可商用。個人、學習、非營利的改作都可以，要保留 `LICENSE` 最上面那行 Required Notice。想商用的話開 issue 聊。

嚴格說這不算 OSI 定義的開源，是「公開原始碼」。

用到的第三方元件（RIFE、onnxruntime-web、OpenCV.js、MediaPipe、Mediabunny、fflate、Lucide）各自照原本的授權，清單在 `THIRD_PARTY.md`。

---

## English

Browser-only tool that turns a sequence of images into a smooth animation: sort (by name, time, similarity or pose), align, AI frame interpolation (RIFE v4.9 via onnxruntime-web, WebGPU or WASM; OpenCV optical flow as fallback), export MP4 / WebM / GIF / PNG. Nothing is uploaded and no remote AI is called.

Run locally: `node tools/fetch_vendor.mjs` (≈80 MB, SHA-256 checked), then `python -m http.server 8000` and open http://localhost:8000/. Tests: `node tests/test_core.mjs`.

License: PolyForm Noncommercial 1.0.0 (source-available, non-commercial). Third-party components keep their own licenses, see `THIRD_PARTY.md`.
