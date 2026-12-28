# Resume, wides, bowler type and challenges: headset changes (API v2.9)

**For:** the VR (Meta Quest) development team
**Date:** 28 December 2026
**Status:** additive. Current headset builds keep working, but players only get these features once the headset sends the new fields.

| # | Change | What the headset must do |
|---|--------|--------------------------|
| 1 | An innings can be resumed after the headset comes off | Read `resume`, call `/start` with `"resume": true`, continue from `nextBall` |
| 2 | Wide balls | Send the wide with `extra` and `extraNo`, then bowl the same ball again |
| 3 | Bowler type and speed | Add `bowlerType` and `speedKph` to each ball |
| 4 | Challenges (friendly matches) | Show matches where `isChallenge` is `true` |
| 5 | Spelling | Check that every screen says "Verification" |

Headers, base URL and response envelope are the same as for every other headset call.

---

## 1. Resume an innings

Before, a headset that went quiet for 3 minutes ended the innings with a score of 0. **That no longer happens.**

| When the headset goes quiet for 3 minutes | What the server does |
|---|---|
| No ball bowled yet | Forgets the attempt. The player presses Play and starts normally. |
| At least one ball bowled | Pauses the innings. It can be resumed from the last ball until the round closes. |

While an innings is paused, the opponent may bat. The paused player then resumes when the opponent has finished, and is now chasing.

If the round closes first, the runs made so far count as the score.

### 1.1 Find out there is something to resume

`GET /matches/current` has a new field, `match.resume`. It is `null` when there is nothing to resume.

```json
"resume": { "nextBall": 9, "legalBalls": 8, "totalRuns": 23, "wicketsLost": 1 }
```

### 1.2 Resume

```json
POST /matches/{matchId}/start
{ "userId": "8a3e…", "resume": true }
```

The response has the same `resume` object. Set the scoreboard to `totalRuns` and `wicketsLost`, and bowl ball `nextBall`. When the innings ends, send `/scores` with the **whole** innings, including the runs from before the pause.

Always sending `"resume": true` is safe. With nothing to resume, it starts a normal innings and `resume` is `null`.

### 1.3 Errors

| Status | `error.code` | When | What to do |
|---|---|---|---|
| `409` | `INNINGS_ALREADY_STARTED` | Balls were bowled and `resume` was not sent. | Call again with `"resume": true`. |
| `409` | `INNINGS_PAUSED` | From `/balls` or `/heartbeat`: the player was away and the opponent is batting now. | Stop the innings. Poll `/matches/current` and resume when the opponent is done. |
| `409` | `CONFLICT` | From `/start`: the opponent is batting right now. | Wait, then try again. |

---

## 2. Wide balls

A wide adds at least 1 run and does not use up a ball. The same ball is bowled again.

Send the wide with the number of the ball **that will be bowled again**, plus two new fields:

| Field | Type | Meaning |
|---|---|---|
| `extra` | `"wide"` | Leave it out for a normal ball. |
| `extraNo` | integer, from 1 | `1` for the first wide on this ball, `2` for the second. Leave it out for a normal ball. |

Example: ball 3 is a wide, then ball 3 is bowled again and hit for four.

```json
{ "userId": "8a3e…", "balls": [
  { "seq": 3, "extra": "wide", "extraNo": 1, "runs": 1, "totalRuns": 6,  "wicketsLost": 0 },
  { "seq": 3,                                "runs": 4, "totalRuns": 10, "wicketsLost": 0 }
] }
```

- `runs` on a wide is at least 1 and is included in `totalRuns`.
- `legalBalls` in the response does not count wides.
- A wide on the last ball does not end the innings.
- `ballsFaced` in `/scores` counts normal balls only.
- Resending a wide is safe: the server stores each `seq` and `extraNo` pair once.

---

## 3. Bowler type and speed

Both fields are optional, on any ball. The website shows them next to the ball, for example "Fast · 142 km/h".

| Field | Allowed values |
|---|---|
| `bowlerType` | `fast`, `medium`, `spin`, `off_spin`, `leg_spin` |
| `speedKph` | A number from 20 to 200, in km/h. It is rounded. |

A value the server does not know is ignored. The ball itself is still stored.

---

## 4. Challenges

Two players can now play a friendly match, arranged on the website. It has no tournament and does not change rankings.

- An accepted challenge appears in the `matches` list of `GET /matches/current` with `"isChallenge": true`, `"tournamentId": null` and `"roundLabel": "Challenge"`.
- When the player has no open tournament match, the challenge is also returned as `match`, so current builds can already play it.
- When they have both, the tournament match always comes first. To open the challenge, call `GET /matches/current?userId=…&matchId=…`.
- Use the `overs` and `ballsPerInnings` of the match. Playing it uses the same `/start`, `/balls` and `/scores` calls.
- A tie is replayed in the same match, as in a tournament.

---

## 5. Spelling of "Verification"

A misspelling of "Verification" was reported. The website, the API and the emails spell it correctly, so please check the link-code screen in the headset app.

---

## 6. Test checklist

- [ ] Press Play, take the headset off for 4 minutes before the first ball, put it on: the innings starts normally.
- [ ] Take the headset off for 4 minutes after ball 3: the innings resumes at ball 4 with the same score.
- [ ] Take it off, let the opponent bat, then resume: the target is shown and the innings continues.
- [ ] After a resume, `/scores` includes the runs from before the pause.
- [ ] A wide adds a run, and the over still has six normal balls.
- [ ] Two wides on the same ball are sent as `extraNo` 1 and 2.
- [ ] Each ball shows its bowler type and speed on the website.
- [ ] A challenge can be chosen and played while a tournament match is open.
