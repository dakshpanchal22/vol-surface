# Vol surface: BTC and ETH options

Live implied volatility surface for the two liquid crypto option books, built
from the public Deribit API. No key, no account, no build step.

**Live: https://dakshpanchal22.github.io/vol-surface/**

![The surface](screenshot.png)

A vol surface is the thing an options desk actually reads. It is not one
number per option: it is implied volatility as a function of strike and
expiry, fitted so it can be interrogated at any point, and checked so you know
whether the shape is internally consistent. This project builds that, for
every listed BTC and ETH expiry, in the browser, on every page load.

## What it does

- Pulls the full Deribit option chain for BTC and ETH (one call per currency,
  public endpoint, no key).
- Keeps out-of-the-money quotes only, converts coin prices to USD with the
  index, and derives the forward from put-call parity.
- Inverts Black-76 to get implied volatility for every quote.
- Fits raw SVI to each expiry in total variance, and reports the fit error per
  slice instead of hiding it.
- Draws the surface as a 3D mesh you can rotate with a finger or a mouse, with
  the tenor structure and the smile visible at the same time.
- Checks butterfly arbitrage two ways (on the fitted curve, and on the quotes
  themselves with executable prices) and calendar arbitrage across tenors.
- Prices any strike and expiry off the fitted slice, with the Greeks, and shows
  the live quote next to the model price when one exists.
- States what the checks found, including when they find something.

## Method

### Data

`get_book_summary_by_currency` returns every listed option with bid, ask, mark
price, mark IV, open interest and the synthetic future for its expiry. That is
one request per currency, which is why the page loads fast on a phone.
`get_index_price` gives the index used to convert coin prices to USD.

Deribit quotes option prices in the underlying coin. This project converts with
the index price, so a BTC-25DEC26-44000-C marked at 0.0472 BTC is 2,116 USD at
an index of 44,800.

Expiries inside 24 hours are dropped: their implied vol is dominated by the
last few hours of gamma and says nothing about the surface.

### Forward

Two forwards are computed for every expiry and shown side by side on the smile
panel:

1. Deribit's synthetic future (`underlying_price`), which is what the exchange
   builds from its own book.
2. Put-call parity: `C - P = F - K` with `r = 0`, solved as `F = K + (C - P)`
   and taken as the median over the five strikes closest to the money.

On 18 Dec 2026 the two agreed to a median of 0.8 bp for BTC and 0.5 bp for ETH.
The parity forward is the cross-check, not the input: Deribit's marks are built
on its own forward, so inverting them with a different one would introduce a
small, pointless inconsistency.

### Implied volatility

Black-76 with `r = 0`:

```
C = F N(d1) - K N(d2),  d1 = (ln(F/K) + sigma^2 T / 2) / (sigma sqrt(T)),  d2 = d1 - sigma sqrt(T)
```

Inverted by bisection on `[1e-4, 5.0]`, which is slower than Newton but cannot
fail to converge on a monotone price. The price used is the mid where a bid and
ask both exist, otherwise Deribit's mark price.

Checked against Deribit's own `mark_iv`: median difference 0.28 vol points on
BTC and 0.30 on ETH, almost all of it explained by using the mid rather than
the mark price.

### SVI

Each expiry is fitted independently with Gatheral's raw SVI in total variance
`w = sigma^2 T`:

```
w(k) = a + b ( rho (k - m) + sqrt((k - m)^2 + sigma^2) ),   k = ln(K/F)
```

The fit is a Levenberg-Marquardt least squares in total variance, with the
parameters reparameterised as `b = exp(beta)`, `rho = tanh(r)`, `sigma = exp(s)`
so the optimiser cannot wander into `b < 0` or `|rho| > 1`. A penalty term
keeps `a + b sigma sqrt(1 - rho^2) >= 0`, that is, total variance non-negative
everywhere. Six starting points are tried per slice and the best is kept.

The bounds on `sigma` and `b` are deliberate. Without them the optimiser happily
converges to the linear-wing limit (`b` large, `sigma` near zero), which
reproduces the quotes but produces a V-shaped slice with no usable curvature and
often a negative density.

Only quotes with `|k| <= 0.55` enter the fit. Fitted slices are reported exactly
as they come out; nothing is smoothed afterwards.

### Arbitrage

Three tests, because they fail differently.

**Butterfly on the fit.** Gatheral's condition, evaluated on a grid across the
strikes that expiry actually quotes:

```
g(k) = (1 - k w'/(2w))^2 - (w'^2 / 4)(1/w + 1/4) + w''/2  >=  0
```

A negative `g` means the fitted slice implies a negative risk-neutral density,
which no set of option prices can produce.

**Butterfly on the quotes.** Every out-of-the-money quote is converted to a call
price through parity (`C = P + F - K`), so both wings sit on one curve. For each
triple of adjacent strikes the interpolated butterfly value must be
non-negative:

```
w1 C(K1) + w3 C(K3) - C(K2) >= 0,   w1 = (K3-K2)/(K3-K1),  w3 = (K2-K1)/(K3-K1)
```

This runs twice: once on mid prices, once on executable prices (pay the ask for
the wings, receive the bid for the body). A mid-price violation that disappears
at executable prices is a bid-ask artefact, not an arbitrage.

**Calendar.** Fitted total variance at a fixed log-moneyness must not fall as
tenor grows: `w(k, T2) >= w(k, T1)` for `T2 > T1`. Checked over the strikes that
both adjacent slices quote, because outside that range it is extrapolation.

## Results, 18 Dec 2026 11:13 UTC

BTC at 44,791, ETH at 1,431.

| | BTC | ETH |
| --- | --- | --- |
| Expiries fitted | 11 | 11 |
| Out-of-the-money quotes | 337 | 256 |
| Median SVI fit error | 0.24 vol pts | 0.25 vol pts |
| Worst single quote | 2.97 vol pts | 4.20 vol pts |
| Executable butterfly violations | 0 | 0 |
| Mid-price butterfly violations | 12 | 6 |
| Calendar crossings inside quoted strikes | 0 | 0 |
| ATM 30-day implied vol | 65.6% | 67.5% |

Every mid-price butterfly violation sat inside the bid-ask spread: none of them
survives at executable prices. That is the honest reading of the book at that
moment, and the page reports both counts so the distinction stays visible.

BTC:

| expiry | days | forward | quotes | ATM IV | SVI RMSE | worst | g min | butterfly | calendar |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 19DEC26 | 1.1 | 44785 | 28 | 68.4% | 1.38 | 2.90 | 0.16 | clean | clean |
| 20DEC26 | 2.1 | 44782 | 28 | 59.3% | 0.83 | 1.80 | 0.16 | clean | clean |
| 21DEC26 | 3.1 | 44779 | 24 | 59.6% | 0.40 | 0.78 | 0.07 | clean | clean |
| 25DEC26 | 7.1 | 44776 | 39 | 67.2% | 1.02 | 2.97 | 0.04 | 6 mid | clean |
| 1JAN27 | 14.1 | 44783 | 24 | 66.4% | 0.38 | 0.91 | 0.31 | clean | clean |
| 8JAN27 | 21.1 | 44796 | 13 | 65.5% | 0.11 | 0.23 | 0.79 | clean | clean |
| 29JAN27 | 42.1 | 44836 | 47 | 65.4% | 0.24 | 0.60 | 0.25 | 1 mid | clean |
| 26FEB27 | 70.1 | 44911 | 45 | 63.8% | 0.15 | 0.43 | 0.57 | 1 mid | clean |
| 26MAR27 | 98.1 | 45063 | 31 | 63.0% | 0.13 | 0.35 | 0.57 | 2 mid | clean |
| 25JUN27 | 189.1 | 45489 | 29 | 59.9% | 0.07 | 0.15 | 0.68 | 1 mid | clean |
| 24SEP27 | 280.1 | 45977 | 29 | 58.2% | 0.11 | 0.25 | 0.71 | 1 mid | clean |

ETH:

| expiry | days | forward | quotes | ATM IV | SVI RMSE | worst | g min | butterfly | calendar |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 19DEC26 | 1.1 | 1431 | 29 | 67.7% | 1.37 | 2.86 | 0.13 | 2 mid | clean |
| 20DEC26 | 2.1 | 1431 | 30 | 57.7% | 0.61 | 1.48 | 0.10 | 1 mid | clean |
| 21DEC26 | 3.1 | 1431 | 24 | 58.4% | 0.35 | 0.73 | 0.15 | 1 mid | clean |
| 25DEC26 | 7.1 | 1431 | 34 | 67.4% | 1.34 | 4.20 | 0.12 | 2 mid | clean |
| 1JAN27 | 14.1 | 1431 | 16 | 66.9% | 0.18 | 0.51 | 0.29 | clean | clean |
| 8JAN27 | 21.1 | 1432 | 14 | 66.8% | 0.26 | 0.44 | 0.34 | clean | clean |
| 29JAN27 | 42.1 | 1433 | 32 | 67.4% | 0.25 | 0.46 | 0.36 | clean | clean |
| 26FEB27 | 70.1 | 1436 | 25 | 67.5% | 0.06 | 0.11 | 0.54 | clean | clean |
| 26MAR27 | 98.1 | 1440 | 17 | 68.5% | 0.08 | 0.16 | 0.64 | clean | clean |
| 25JUN27 | 189.1 | 1453 | 17 | 65.8% | 0.06 | 0.14 | 0.72 | clean | clean |
| 24SEP27 | 280.1 | 1467 | 18 | 64.8% | 0.08 | 0.24 | 0.75 | clean | clean |

`SVI RMSE` and `worst` are in vol points. `g min` is the minimum of Gatheral's
butterfly function on the quoted strike range. `butterfly` counts mid-price
violations (the executable count is zero on every slice).

Reproduce with `node build-snapshot.mjs`.

## What this does not do

- **No rate, no dividend.** `r = 0` throughout. On a 280-day expiry the true
  discounting is worth a fraction of a vol point; on a 1-day expiry it is
  irrelevant. It is an approximation, not a claim.
- **One snapshot at a time.** Nothing here says the surface predicts anything.
  It measures the shape of the book now.
- **Thin slices stay thin.** 8JAN27 has 13 usable quotes and 24SEP27 has 29. A
  five-parameter fit through 13 points is not the same object as one through 47,
  which is why the quote count is printed next to every slice.
- **The wings are extrapolation.** Outside the last quoted strike the fit keeps
  going and nobody has traded there. The surface is drawn on standardised
  moneyness, `k / (sigma_atm sqrt(T))`, and forced to be monotone in tenor for
  display; the table reports the raw fits, not the display.
- **SVI is fitted per expiry, not jointly.** A global parameterisation (SSVI,
  or a jointly constrained fit) would guarantee calendar consistency by
  construction. Here calendar consistency is measured, and inside the quoted
  strikes it held on every pair in this snapshot. Outside them, independent
  slices can and do cross.
- **Equal weights.** Each quote gets the same weight in total variance. Vega
  weighting or inverse-spread weighting would fit the liquid strikes harder and
  the wings less. The current choice is the simplest one that is defensible.
- **Mid prices are not tradable.** The mid-price butterfly count exists to show
  how much of the apparent arbitrage is spread, not to claim it is real.
- **Coin-margined.** Deribit options settle in the coin. The USD conversion uses
  the index, so a basis move shifts levels slightly without changing shape.

Not investment advice. No orders are placed, no keys are held, nothing is
recommended.

## Run it locally

```
python3 -m http.server 8000
```

Then open `http://localhost:8000`. The page fetches Deribit directly; if the API
does not answer it falls back to `snapshot.json`, and says so in the header.

To rebuild the snapshot and the tables above:

```
node build-snapshot.mjs
```

Node 18 or newer, no dependencies.

## Files

| file | what is in it |
| --- | --- |
| `index.html`, `styles.css` | layout and the visual system |
| `volmath.js` | Black-76, implied vol, Greeks, SVI fit, arbitrage tests |
| `pipeline.js` | Deribit chain to per-expiry quotes to fits to surface grid |
| `app.js` | the interface: surface, smile, term structure, table, pricer |
| `snapshot.json` | last good chain, used when the live feed fails |
| `build-snapshot.mjs` | rebuilds the snapshot and prints the tables |

No framework, no bundler, no dependencies. The 3D surface is about 150 lines of
canvas 2D projection code, which is less code than wiring up a WebGL library and
enough for 900 quads at 60fps.

MIT.
