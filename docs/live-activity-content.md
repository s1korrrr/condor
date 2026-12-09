# Fleet Live Activity v1

The response from `GET /api/v1/push/live-activities/content?server=<server>` has
the same shape as `aps.content-state` in ActivityKit start and update pushes.
The following fields qualify the rolling 24-hour PnL and the individual bot
reports. Clients should decode them as optional for compatibility with earlier
servers.

| Field | Type | Meaning |
| --- | --- | --- |
| `day_pnl` | Decimal string | The observed 24-hour change. Condor omits it when the day is stale, coverage is partial, or no number is available. It keeps a nonzero sub-cent amount when two-place rounding would otherwise show zero. |
| `pnl_unit` | String | Quote currency of `day_pnl`, when available. |
| `day_partial` | Boolean | True when a contributor has a short window, fewer bots contribute than expected, or there is unrecorded time in the window. |
| `day_stale` | Boolean | True when the day window is stale or any live bot counted in it has stale PnL. It is also true if the PnL section is stale, or an amount arrives without an available PnL section. False accompanies an available day amount with no known staleness. |
| `bot_quality` | Object keyed by bot ID | Quality of bot data in the Fleet glance, including paper bots. See the fields below. |
| `bot_quality_partial` | Boolean | True when the glance or push size budget limits the included bot entries, or a bot entry is unavailable. An omitted entry has unknown quality. |

Each `bot_quality[botID]` entry can carry these Boolean fields.

- `report_stale` is the bot card's report freshness flag.
- `pnl_day_stale` describes the bot's own 24-hour PnL freshness independently
  of the report.
- `pnl_day_partial` is true if the bot's 24-hour history starts late or
  contains unrecorded time.

An absent Boolean means unknown. The existing top-level `stale` flag remains
the overall PnL and wallet section status. Use `day_stale` for the
24-hour amount's specific freshness.

A partial day carries `day_partial: true` without `day_pnl` or `pnl_unit`.
This lets compact ActivityKit views display the amount as unavailable. For a
complete day, the wire value preserves small nonzero amounts. The current Apple
app's four-place sub-cent display can still round a value such as `-0.00001`
to `0.0000`.

If an APNs start or update exceeds 4 KiB, Condor first drops the Market index's
sparkline, then removes per-bot entries in descending bot ID order
until it fits. The payload retains the Market index headline and fleet-level
quality flags. Condor sets `bot_quality_partial` when it removes bot entries.

To enable remote updates, the app registers its iPhone at
`POST /api/v1/push/devices`, which returns HTTP 200 with a `device.device_id`.
Then call `POST /api/v1/push/live-activities` for each ActivityKit token. Send `device_id`, `server`, `environment`,
`bundle_id`, `token`, and `kind`. Use `kind: "update"` with `activity_id`
for an activity's update token. Use `kind: "start"` with `activity_id`
omitted for the iPhone's push-to-start token. ActivityKit registration returns
HTTP 201 with an opaque `id`. Re-registering the token returns its existing ID. The app can remove a registration through
`DELETE /api/v1/push/live-activities/{id}`.
