# MeshCentral VM Scheduler Plugin

A booking system for MeshCentral that lets users reserve time slots on managed VMs/devices.

---

## Features

- **Per-device booking calendar** — weekly grid view with 30-minute slots
- **Conflict detection** — rejects overlapping bookings server-side
- **Click-to-book** — click any empty slot to pre-fill the form
- **My vs others** — your bookings shown in blue, others in amber
- **Delete own bookings** — admins can delete any booking
- **Upcoming bookings list** — sorted list below the calendar
- **Persistent storage** — uses MeshCentral's built-in NeDB/MongoDB

---

## Installation

### 1. Enable plugins in MeshCentral

Edit `meshcentral-data/config.json` and add to the `settings` section:

```json
"plugins": {
  "enabled": true
}
```

Restart MeshCentral after this change.

### 2. Install the plugin

**Option A — via the UI (once hosted):**
1. Log in as a full administrator
2. Go to **My Server → Plugins**
3. Click **Download Plugin** and paste your `config.json` URL

**Option B — manual install:**
1. Copy the `vmscheduler/` folder into:
   ```
   meshcentral-data/plugins/vmscheduler/
   ```
2. Restart MeshCentral

---

## File Structure

```
vmscheduler/
├── config.json          # Plugin metadata (required by MeshCentral)
├── vmscheduler.js       # Server-side Node.js module
└── vmscheduler_ui.js    # Client-side browser JavaScript
```

---

## How It Works

### Backend (`vmscheduler.js`)

- Hooks into `server_startup` to register Express REST routes:
  - `GET  /vmscheduler/bookings?nodeId=<id>` — fetch bookings for a device
  - `POST /vmscheduler/bookings`             — create a booking
  - `DELETE /vmscheduler/bookings/:id`       — delete a booking
- Stores data in MeshCentral's database under the `plugin_vmscheduler` collection
- Enforces conflict detection and max 24-hour booking length server-side
- Users can only delete their own bookings; site admins can delete any

### Frontend (`vmscheduler_ui.js`)

- Uses the `registerPluginTab` hook to add a **📅 Bookings** tab on every device page
- Renders a scrollable weekly calendar with 30-minute slot rows
- Clicking an empty cell pre-fills the booking form
- All API calls go to the REST endpoints above via `fetch()`

---

## Customisation

| What | Where |
|------|-------|
| Slot height (minutes) | `SLOT_H` constant in `buildCalendar()` in `vmscheduler_ui.js` |
| Max booking duration | Server-side check in `vmscheduler.js` (default: 24 h) |
| Colours / fonts | CSS block in `injectStyles()` in `vmscheduler_ui.js` |
| Tab label | `registerPluginTab` in both `vmscheduler.js` and `vmscheduler_ui.js` |

---

## Permissions

| Action | Who |
|--------|-----|
| View bookings | Any logged-in user with device access |
| Create booking | Any logged-in user with device access |
| Delete own booking | The booking owner |
| Delete any booking | Site administrator |

---

## Changelog

### 1.0.0
- Initial release
- Weekly calendar grid, booking form, upcoming list
- Conflict detection, owner-only deletion
