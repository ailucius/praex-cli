# Third-party notices

Praex is a fork of OpenCode and distributes code from it under the MIT license.

## OpenCode

https://github.com/anomalyco/opencode

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Typefaces

Hanken Grotesk (`packages/app/public/assets/hanken-grotesk.woff2`, `hanken-grotesk-ext.woff2`) is licensed under the
SIL Open Font License, version 1.1 (https://openfontlicense.org). The files are the unmodified Latin and Latin Extended
webfont subsets published by Fontsource. Upstream: https://github.com/marcologous/hanken-grotesk

Geist Mono (`packages/app/public/assets/geist-mono.woff2`), used for code, is licensed under the SIL Open Font License,
version 1.1. The file is the unmodified Latin webfont subset published by Fontsource.
Upstream: https://github.com/vercel/geist-font

The PRAEX wordmark in `packages/ui/src/components/logo.tsx` is drawn from the outlines of Marcellus, also under the SIL
Open Font License, version 1.1. Upstream: https://fonts.google.com/specimen/Marcellus

Marcellus (`packages/app/public/assets/marcellus.woff2`, `marcellus-ext.woff2`), used for the home headline, is licensed
under the SIL Open Font License, version 1.1. The files are the unmodified Latin and Latin Extended webfont subsets
published by Fontsource. Upstream: https://fonts.google.com/specimen/Marcellus

## Speech models

The desktop app can turn speech into text, and read answers aloud, on the user's own computer. It downloads the chosen
models from Hugging Face the first time; they are not part of this repository or of the installers.

- Moonshine base by Useful Sensors, MIT license. Upstream: https://huggingface.co/UsefulSensors/moonshine-base,
  files from https://huggingface.co/onnx-community/moonshine-base-ONNX
- Parakeet TDT 0.6B v3 by NVIDIA, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/), converted to
  ONNX and quantized to 8 bits. Upstream: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3, files from
  https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx
- Supertonic 3 by Supertone, the voice for answers, licensed under the OpenRAIL-M license. Its use restrictions
  (Attachment A of the license) also apply to everyone who uses the voice in Praex. Upstream and license:
  https://huggingface.co/Supertone/supertonic-3

They run on ONNX Runtime Web by Microsoft, MIT license (https://github.com/microsoft/onnxruntime).

## npm dependencies

Bundled npm packages carry their own licenses; see each package's metadata under
`node_modules` in a source checkout, or the package registry entries.
