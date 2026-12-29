# 第三方元件 / Third-party components

本專案自己的程式碼用 PolyForm Noncommercial 1.0.0（見 `LICENSE`）。下面這些是別人的作品，各自照原本的授權，**不受**我們的不可商用條款限制。

Our own code is PolyForm Noncommercial 1.0.0 (see `LICENSE`). The components below belong to their authors and keep their original licenses.

| 元件 Component | 用途 Used for | 授權 License | 在哪 Where |
|---|---|---|---|
| RIFE v4.9（Megvii 的演算法，權重 hzwer/Practical-RIFE，ONNX 轉檔 yuvraj108c/rife-onnx，打包 edgetools/rife） | AI 補幀 AI frame interpolation | MIT | `vendor/rife/`（`tools/fetch_vendor.mjs` 下載 / downloaded） |
| onnxruntime-web 1.31.1（Microsoft） | 在瀏覽器跑模型 run the model in the browser | MIT | `vendor/ort/`（下載 / downloaded） |
| OpenCV.js 4.10.0 | 光流補幀、特徵點對齊 optical flow, feature alignment | Apache-2.0 | `vendor/opencv/`（下載 / downloaded） |
| MediaPipe Tasks Vision 1.5.0＋Pose Landmarker Lite（Google） | 姿勢排序 pose-based sorting | Apache-2.0（模型卡 model card: BlazePose GHUM 3D） | `vendor/mediapipe/`（下載 / downloaded） |
| Mediabunny | 封裝 MP4／WebM / MP4 & WebM muxing | MPL-2.0 | `lib/mediabunny.min.mjs`（原封不動 unmodified） |
| fflate | PNG 序列打包 ZIP / zipping PNG sequences | MIT | `lib/fflate.js` |
| Lucide | 介面圖示 UI icons（`src/ui/icons.js` 內嵌 inlined） | ISC | https://lucide.dev/license |

授權全文在各資料夾的 `LICENSE*` 檔。Full license texts are in the `LICENSE*` files next to each component.
