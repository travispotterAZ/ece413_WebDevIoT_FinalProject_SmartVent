# SmartVent Web Development Plan

Owner: Travis Potter. Due Monday, December 14, 11:59 PM. Target: feature complete Saturday, December 12.

## Stack

- Plain HTML, CSS and JavaScript (no build step), served by nginx on EC2
- `amazon-cognito-identity-js` for register, confirm, login and logout
- Chart.js for reading history (optional)

## Pages

| File | Contents | Login needed |
|---|---|---|
| `index.html` | Application, sensors, outputs, automatic rule, architecture diagram, team and contributions | No |
| `register.html` | Sign up and email confirmation code | No |
| `login.html` | Log in | No |
| `dashboard.html` | Add nodes, view and control each node | Yes |
| `references.html` | APIs, libraries, external code and AI tools, with links | No |

Every page has the same navigation bar, with logout shown when signed in.

Shared files: `styles.css`, `config.js` (API URL, user pool ID, app client ID), `auth.js`, `api.js`, `dashboard.js`.

## Dashboard

One card per registered node:

- Node name and ID
- Temperature and humidity
- Mode (AUTO or MANUAL) and vent state, as reported by the device
- Last update time, marked "offline" if older than 30 seconds
- Buttons: Open, Half open, Close, Auto
- Threshold input with Save
- Recent history

Plus an "Add node" form.

## Behavior

- Poll `GET /readings/{node}` every 3 seconds.
- After a command, show "Waiting for device" until a newer status matches. After 10 seconds, show "Device did not confirm".
- Never change the displayed state just because a button was pressed.
- Show a clear message when data cannot load or a command cannot be sent.
- On a `401`, send the user to the login page.

## Responsive design

- Add the viewport meta tag on every page.
- Cards in one column on phones, two on tablets and desktops.
- Test at about 375 px, 768 px and 1280 px wide.

## Schedule

| Day | Goal |
|---|---|
| Tue 12/8 | Agree message format with partner, create repository |
| Wed 12/9 | AWS data path for both nodes, using test messages |
| Thu 12/10 | Cognito, protected API, register and login pages |
| Fri 12/11 | Dashboard and controls, deploy to EC2 |
| Sat 12/12 | Test with real hardware, project and references pages |
| Sun 12/13 | Pitch video, demo video, documentation |
| Mon 12/14 | Final checks and submission |

## Test checklist

- [ ] Register, confirm, log in, log out
- [ ] Add R1 and R2
- [ ] Both nodes update separately
- [ ] A command to R1 does not change R2
- [ ] Manual commands work, and Auto restores sensor control
- [ ] Changing the threshold changes behavior
- [ ] Requests without a token are rejected
- [ ] A second account cannot read or control your nodes
- [ ] Errors show when the network or gateway is off
- [ ] Layout works on phone, tablet and desktop