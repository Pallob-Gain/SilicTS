<!-- SilicTS benchmark notes. Project license not selected. -->

# COM8 operation timings on 2026-12-21

Each pair uses the same application package on the 240 MHz reference board. See the [measurement notes](reference-board-ng.md) for build details and limitations.
Main and changing JSON are single pairs. Async and the final extended images use both orders. Different groups used different snapshots. These rows cannot certify a single release.

Times include loop overhead and use µs per operation unless the case says ms. Negative differences mean less time. The first round is reported separately. A review entry marks a repeated increase, a smaller increase below the threshold, a change in one order only, or a first-use warning. Empty review cells make no claim of equivalence.

## Speed extended, final decoder

Package SHA-256 prefix `00377d758437`. Candidate/control geometric mean 0.9206.

| Case | Control | Candidate | Difference | Change | First round control → candidate | Review |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| map-set-8 | 18.8125 | 18.4375 | -0.375 | -1.9934% | 17.625 → 17.625 |  |
| set-add-8 | 9.375 | 9.625 | +0.25 | +2.6667% | 10.3125 → 9 |  |
| map-get-8 | 0.372 | 0.365 | -0.007 | -1.8817% | 0.381 → 0.376 |  |
| map-has-8 | 0.219 | 0.2075 | -0.0115 | -5.2511% | 0.218 → 0.2115 |  |
| set-has-8 | 0.2475 | 0.2335 | -0.014 | -5.6566% | 0.2555 → 0.239 |  |
| map-for-of-8 | 2.5 | 2.5115 | +0.0115 | +0.46% | 2.493 → 2.5215 |  |
| set-for-of-8 | 2.332 | 2.342 | +0.01 | +0.4288% | 2.397 → 2.359 |  |
| map-keys-next-8 | 6.375 | 6.3125 | -0.0625 | -0.9804% | 6 → 6.75 | first use |
| map-set-64 | 2.703 | 2.6795 | -0.0235 | -0.8694% | 2.766 → 2.6565 |  |
| set-add-64 | 1.305 | 1.234 | -0.071 | -5.4406% | 1.5 → 1.219 |  |
| map-get-64 | 0.373 | 0.357 | -0.016 | -4.2895% | 0.357 → 0.3575 |  |
| map-has-64 | 0.209 | 0.2015 | -0.0075 | -3.5885% | 0.2095 → 0.199 |  |
| set-has-64 | 0.2405 | 0.225 | -0.0155 | -6.4449% | 0.2485 → 0.226 |  |
| map-for-of-64 | 0.642 | 0.658 | +0.016 | +2.4922% | 0.638 → 0.663 |  |
| set-for-of-64 | 0.555 | 0.543 | -0.012 | -2.1622% | 0.704 → 0.66 |  |
| map-keys-next-64 | 0.844 | 0.891 | +0.047 | +5.5687% | 0.859 → 0.914 |  |
| map-set-256 | 0.7715 | 0.777 | +0.0055 | +0.7129% | 0.787 → 0.785 |  |
| set-add-256 | 0.58 | 0.551 | -0.029 | -5% | 0.631 → 0.5585 |  |
| map-get-256 | 0.365 | 0.35 | -0.015 | -4.1096% | 0.3915 → 0.351 |  |
| map-has-256 | 0.216 | 0.1995 | -0.0165 | -7.6389% | 0.2215 → 0.2055 |  |
| set-has-256 | 0.241 | 0.224 | -0.017 | -7.0539% | 0.2425 → 0.225 |  |
| map-for-of-256 | 0.455 | 0.464 | +0.009 | +1.978% | 0.4765 → 0.456 |  |
| set-for-of-256 | 0.365 | 0.342 | -0.023 | -6.3014% | 0.398 → 0.3495 |  |
| map-keys-next-256 | 0.293 | 0.301 | +0.008 | +2.7304% | 0.293 → 0.295 |  |
| class-local-read | 0.09 | 0.074 | -0.016 | -17.7778% | 0.088 → 0.074 |  |
| class-escaping-store | 2.27 | 1.965 | -0.305 | -13.4361% | 2.531 → 2.2615 |  |
| json-parse-32B | 17.211 | 16.805 | -0.406 | -2.359% | 23.6175 → 21.086 |  |
| json-typed-32B | 14.75 | 14.344 | -0.406 | -2.7525% | 14.7735 → 14.289 |  |
| json-parse-128B | 28.1485 | 19.164 | -8.9845 | -31.9182% | 28.938 → 19.164 |  |
| json-typed-128B | 26.1485 | 15.867 | -10.2815 | -39.3197% | 26.2035 → 15.6485 |  |
| json-parse-1024B | 40.8205 | 29.75 | -11.0705 | -27.12% | 42.68 → 29.7895 |  |
| json-typed-1024B | 38.477 | 26.211 | -12.266 | -31.8788% | 39.8205 → 26.211 |  |
| generator-for-of | 0.109 | 0.078 | -0.031 | -28.4404% | 0.1055 → 0.074 |  |
| async-for-await | 28.75 | 29.7815 | +1.0315 | +3.5878% | 803.9065 → 809.7815 | first use |
| round-ms | 61.357 | 58.2695 | -3.0875 | -5.032% | 75.273 → 71.808 |  |

Local capture order under `out/ng87`

```text
speed/extended-capture-OwdwUD/run.bin
splitfast/extended-capture-8jQDCy/run.bin
splitfast/extended-capture-EAaS1z/run.bin
speed/extended-capture-59hTec/run.bin
```

## Default extended, final decoder

Package SHA-256 prefix `00377d758437`. Candidate/control geometric mean 0.8994.

| Case | Control | Candidate | Difference | Change | First round control → candidate | Review |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| map-set-8 | 22.9375 | 23.3125 | +0.375 | +1.6349% | 22.625 → 22.8125 | first use |
| set-add-8 | 17.625 | 16.8125 | -0.8125 | -4.6099% | 18.75 → 19.1875 | first use |
| map-get-8 | 0.433 | 0.429 | -0.004 | -0.9238% | 0.447 → 0.444 |  |
| map-has-8 | 0.271 | 0.2695 | -0.0015 | -0.5535% | 0.2695 → 0.266 |  |
| set-has-8 | 0.291 | 0.288 | -0.003 | -1.0309% | 0.2995 → 0.2925 |  |
| map-for-of-8 | 2.8535 | 2.9385 | +0.085 | +2.9788% | 2.874 → 2.986 | one order, first use |
| set-for-of-8 | 2.9755 | 3.0355 | +0.06 | +2.0165% | 3.005 → 3.037 |  |
| map-keys-next-8 | 8.5 | 8.625 | +0.125 | +1.4706% | 8.375 → 8.625 | first use |
| map-set-64 | 3.422 | 3.4765 | +0.0545 | +1.5926% | 3.4925 → 3.4765 |  |
| set-add-64 | 2.5935 | 2.492 | -0.1015 | -3.9136% | 2.6325 → 2.5235 |  |
| map-get-64 | 0.42 | 0.408 | -0.012 | -2.8571% | 0.4315 → 0.406 |  |
| map-has-64 | 0.259 | 0.259 | 0 | 0% | 0.2645 → 0.26 |  |
| set-has-64 | 0.281 | 0.2765 | -0.0045 | -1.6014% | 0.283 → 0.2735 |  |
| map-for-of-64 | 0.7745 | 0.7765 | +0.002 | +0.2582% | 0.76 → 0.766 |  |
| set-for-of-64 | 0.8105 | 0.8115 | +0.001 | +0.1234% | 0.9515 → 0.982 |  |
| map-keys-next-64 | 1.156 | 1.1955 | +0.0395 | +3.417% | 1.133 → 1.18 | small repeated slowdown |
| map-set-256 | 0.988 | 0.971 | -0.017 | -1.7206% | 1 → 1.004 |  |
| set-add-256 | 1.051 | 1.004 | -0.047 | -4.4719% | 1.045 → 1.0095 |  |
| map-get-256 | 0.42 | 0.413 | -0.007 | -1.6667% | 0.423 → 0.426 |  |
| map-has-256 | 0.2615 | 0.2575 | -0.004 | -1.5296% | 0.258 → 0.258 |  |
| set-has-256 | 0.282 | 0.275 | -0.007 | -2.4823% | 0.285 → 0.2785 |  |
| map-for-of-256 | 0.55 | 0.55 | 0 | 0% | 0.55 → 0.546 |  |
| set-for-of-256 | 0.583 | 0.583 | 0 | 0% | 0.58 → 0.5895 |  |
| map-keys-next-256 | 0.375 | 0.383 | +0.008 | +2.1333% | 0.375 → 0.41 |  |
| class-local-read | 0.098 | 0.09 | -0.008 | -8.1633% | 0.096 → 0.09 |  |
| class-escaping-store | 9.924 | 2.379 | -7.545 | -76.0278% | 10.4825 → 2.783 |  |
| json-parse-32B | 66.6405 | 42.367 | -24.2735 | -36.4245% | 76.6485 → 48.25 |  |
| json-typed-32B | 34.7735 | 43.805 | +9.0315 | +25.9724% | 35.297 → 44.461 | repeated slowdown, first use |
| json-parse-128B | 68.4685 | 44.859 | -23.6095 | -34.4823% | 69.984 → 44.1485 |  |
| json-typed-128B | 69.758 | 45.797 | -23.961 | -34.3487% | 68.3515 → 45.2265 |  |
| json-parse-1024B | 82.5935 | 57.9535 | -24.64 | -29.8329% | 82.789 → 55.93 |  |
| json-typed-1024B | 81.6875 | 55.531 | -26.1565 | -32.0202% | 82.211 → 54.4215 |  |
| generator-for-of | 0.094 | 0.078 | -0.016 | -17.0213% | 0.098 → 0.082 |  |
| async-for-await | 34.4065 | 35.313 | +0.9065 | +2.6347% | 823.844 → 829.9065 |  |
| round-ms | 109.643 | 99.554 | -10.089 | -9.2017% | 122.7515 → 112.991 |  |

Local capture order under `out/ng87`

```text
control/extended-capture-J9JlAi/run.bin
split/extended-capture-ijVFSx/run.bin
split/extended-capture-dOGUou/run.bin
control/extended-capture-4xfuB6/run.bin
```

## Speed main, checked byte scan

Package SHA-256 prefix `e7846e6112b3`. Candidate/control geometric mean 0.9043.

| Case | Control | Candidate | Difference | Change | First round control → candidate | Review |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| empty-loop | 0.046 | 0.046 | 0 | 0% | 0.046 → 0.046 |  |
| direct-call | 0.056 | 0.056 | 0 | 0% | 0.056 → 0.056 |  |
| closure-call | 0.047 | 0.047 | 0 | 0% | 0.047 → 0.047 |  |
| method-call | 0.052 | 0.052 | 0 | 0% | 0.052 → 0.052 |  |
| class-field-read | 0.054 | 0.054 | 0 | 0% | 0.054 → 0.054 |  |
| class-field-write | 0.086 | 0.086 | 0 | 0% | 0.086 → 0.086 |  |
| object-field-read | 0.042 | 0.042 | 0 | 0% | 0.042 → 0.042 |  |
| array-index-read | 0.1 | 0.1 | 0 | 0% | 0.1 → 0.1 |  |
| array-index-write | 0.098 | 0.098 | 0 | 0% | 0.098 → 0.098 |  |
| array-push-pop | 0.15 | 0.15 | 0 | 0% | 0.15 → 0.15 |  |
| array-for-of | 0.15 | 0.15 | 0 | 0% | 0.15 → 0.15 |  |
| string-equals | 0.18 | 0.18 | 0 | 0% | 0.18 → 0.18 |  |
| string-switch-6 | 0.194 | 0.194 | 0 | 0% | 0.194 → 0.194 |  |
| string-concat | 0.129 | 0.129 | 0 | 0% | 0.129 → 0.129 |  |
| map-get | 0.059 | 0.059 | 0 | 0% | 0.059 → 0.059 |  |
| buffer-index-read | 0.112 | 0.112 | 0 | 0% | 0.112 → 0.112 |  |
| buffer-readInt16LE | 0.129 | 0.129 | 0 | 0% | 0.129 → 0.129 |  |
| class-allocation | 0.05 | 0.05 | 0 | 0% | 0.05 → 0.05 |  |
| json-parse | 0.842 | 0.842 | 0 | 0% | 0.842 → 0.842 |  |
| json-typed | 0.061 | 0.061 | 0 | 0% | 0.061 → 0.061 |  |
| array-map-inclusive | 1.363 | 1.293 | -0.07 | -5.1357% | 1.355 → 1.293 |  |
| clock-read | 1.211 | 1.211 | 0 | 0% | 1.211 → 1.211 |  |
| byte-scan | 3.563 | 0.38 | -3.183 | -89.3348% | 3.563 → 0.38 |  |
| stepped-int16-sum | 0.191 | 0.191 | 0 | 0% | 0.191 → 0.191 |  |
| pcm-level | 59.093 | 47.276 | -11.817 | -19.9973% | 59.094 → 47.275 |  |
| round-ms | 1860.828 | 1870.383 | +9.555 | +0.5135% | 1858.488 → 1865.895 |  |

Local capture order under `out/ng87`

```text
speed/main-capture-pwWOMg/run.bin
v2fast/main-capture-ut3t6L/run.bin
```

## Speed async, private dense frames

Package SHA-256 prefix `5af592e7c96c`. Candidate/control geometric mean 1.0173.

| Case | Control | Candidate | Difference | Change | First round control → candidate | Review |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| async-first-us | 70.5 | 70.5 | 0 | 0% | 514.5 → 524.5 | first use |
| async-short-us | 5.2815 | 5.5005 | +0.219 | +4.1465% | 8.813 → 8.719 |  |
| async-steady-us | 1.647 | 1.665 | +0.018 | +1.0929% | 1.349 → 1.33 |  |

Local capture order under `out/ng87`

```text
speed/async-capture-LtZCTC/run.bin
v2fast/async-capture-v5rX9H/run.bin
v2fast/async-capture-R2AgmL/run.bin
speed/async-capture-SKRmjo/run.bin
```

## Speed changing JSON, before separating the long-string scanner

Package SHA-256 prefix `afc09ca0fd4f`. Candidate/control geometric mean 0.8977.

| Case | Control | Candidate | Difference | Change | First round control → candidate | Review |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| raw-rotated | 67.406 | 50.188 | -17.218 | -25.5437% | 76.375 → 54.656 |  |
| raw-ordered | 42.344 | 40.375 | -1.969 | -4.65% | 43.531 → 42.969 |  |
| typed-ordered | 39.219 | 39.969 | +0.75 | +1.9123% | 39.969 → 40.656 |  |

Local capture order under `out/ng87`

```text
speed/json-rows-capture-SOWHkZ/run.bin
v2fast/json-rows-capture-tcrfNK/run.bin
```
