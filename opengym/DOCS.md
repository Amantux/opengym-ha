# openGym

[openGym](https://github.com/DuarteSantos8/openGym) is a self-hosted gym and body-weight
tracker: plan routines, log workouts (supersets and cardio too), track your weight and see your
progress. This add-on runs it inside Home Assistant. Open **openGym** from the sidebar and you
are already signed in as your Home Assistant user. There is no separate account to create.

## Open it yourself first

**The first person to open openGym becomes its admin.** Install the add-on, start it, and open
**openGym** from the sidebar yourself before anyone else in your household does.

The add-on log confirms who it was:

```text
openGym: HA user Alex is the openGym admin (first profile on this instance)
```

The admin finds the **Admin dashboard** under **Settings → Account** in openGym: who is
training, each profile's history and body weight, disabling accounts, invite codes and the AI
Coach.

## Everyone gets their own profile

- Every Home Assistant user sees openGym in the sidebar, not only Home Assistant admins.
- The first time someone opens it, openGym creates their own profile, named after their Home
  Assistant display name. Workouts, routines and weigh-ins are separate per profile.
- The name is set once, when the profile is created. Changing your name in Home Assistant later
  does not rename your openGym profile.

## Signing out

- **Sign out** only clears openGym on this device. Home Assistant is your sign-in, so the next
  time you open openGym from the sidebar you are signed straight back in.
- **To keep someone out of openGym**, the admin opens **Admin dashboard**, picks their profile
  and chooses **Disable account**. **Enable account** lets them back in.
- **Do not use Delete account for a Home Assistant user.** Their profile and data are deleted,
  and the next time they open openGym they simply get a new, empty profile. Use **Disable
  account** instead.

## Options

All options are optional. With the defaults, openGym works from the sidebar and nowhere else.

| Option | Default | What it does |
| --- | --- | --- |
| `external_url` | blank | The https address of your own reverse proxy in front of port 8099, for example `https://gym.example.com`. Blank = direct access is refused. See below. |
| `password_login` | off | Offer **Sign in with password** on direct access, for profiles that have a password. |
| `invite_only` | off | New profiles made on direct access need an invite code from the admin. Home Assistant users always get their profile. |
| `allow_guest` | off | Show **Continue without account**. A guest's data stays in that one browser: no sync, no backup. |
| `default_lang` | blank | Language the sign-in screen and new profiles start in, such as `de` or `pt-BR`. Blank = each browser's own language. |
| `install_integration` | off | Install the openGym integration that comes with the add-on into Home Assistant. See [Installing the integration](#installing-the-integration). |
| `assistant_access` | off | Offer openGym to Home Assistant's assistants. See [Home Assistant's own assistant](#home-assistants-own-assistant). |
| `assistant_profile` | blank | Whose training they see, by openGym name. Blank = the only profile, otherwise the admin. |
| `coach_uses_home_assistant` | off | The AI Coach uses Home Assistant's AI. See [AI Coach](#ai-coach). |

If an option is invalid (for example an `external_url` with a path in it), the add-on refuses
to start and its log lists every problem at once. Fix them and start it again.

## Use openGym outside Home Assistant (direct access)

Inside Home Assistant you need nothing else, in the browser and in the Home Assistant
Companion app. Set up direct access only if you want the **openGym phone app**, passkeys, or
openGym on its own address.

1. Run an https reverse proxy you control (Caddy, Nginx Proxy Manager, Traefik, a Cloudflare
   Tunnel, ...) for a host name such as `gym.example.com`, forwarding to port 8099 on your Home
   Assistant machine.
2. In the add-on's **Network** tab, map port 8099.
3. On the **Configuration** tab, set `external_url` to that address, for example
   `https://gym.example.com`. Save and restart the add-on. The log then says
   `direct access on port 8099 is ON`.

Things to know:

- **Passkeys need https and are tied to that host name.** Choose it before people register:
  changing `external_url` later stops every passkey made for the old address from working.
- Without `external_url`, port 8099 refuses everything except Home Assistant itself and the MCP
  endpoint (`/mcp`, see [MCP](#mcp-ai-assistants)), which authenticates every request with its
  own token — even when the port is mapped. This stops other devices on your network from
  creating profiles.
- In your proxy, let at least 5 MB through on `/api/` (openGym syncs a whole workout history in
  one request) and 48 MB on `/api/media/` (photos and videos of your own exercises). Do not add
  CORS headers or a login page (SSO, forward-auth) in front of `/api/`: openGym answers those
  itself, and the phone app cannot pair through them.
- **Profiles made by Home Assistant have no passkey or password**, and openGym asks for one of
  those before it adds another. So a Home Assistant profile signs in through Home Assistant only,
  but it *can* pair the phone app (below).
- Someone without a Home Assistant account can create their own profile on the direct address,
  with a passkey (or a password when `password_login` is on). That profile is separate and is
  not linked to any Home Assistant user.
- With `password_login` on, a profile made on the direct address can set a password under
  **Settings → Account → Password**. Switching `password_login` off again locks out profiles
  whose only way in is a password, so have them add a passkey first.

### Pair the openGym phone app

1. Set up direct access as above.
2. Open openGym from the Home Assistant sidebar and go to **Settings → Account → Pair the mobile
   app**. A one-time code appears; it is valid for 5 minutes.
3. In the phone app, choose to connect to your own server, enter your `external_url` address and
   the code.

**Sign out everywhere** (Settings → Account) also unpairs every phone; pair it again afterwards.
Nothing on the phone is lost in the meantime. The Android app can also pair with a plain
`http://` address on your home network, but the code and the app's token then cross your network
unencrypted, and passkeys do not work over http.

## Installing the integration

The openGym integration (the sensors, actions and event below) is installed separately from the
add-on. Pick one way:

- **With HACS (the usual way).** In HACS, open the menu, choose **Custom repositories**, add
  `https://github.com/Amantux/opengym-ha` with the type **Integration**, download **openGym**,
  then restart Home Assistant. HACS keeps it updated from then on.
- **With the add-on.** Turn on `install_integration` on the add-on's **Configuration** tab and
  restart the add-on. When its log says `installed the openGym integration`, restart Home
  Assistant. The add-on updates its copy whenever the add-on itself is updated. It never
  overwrites a copy installed by HACS or by hand, or one that changed after the add-on put it
  there, and turning the option off later removes nothing.

The add-on has Home Assistant's configuration folder mounted read-write whenever it is
installed, with `install_integration` on or off: the folder cannot be mounted only while the
option is on. AppArmor confines openGym's web processes (openGym itself, the add-on's gateway and
its web server) away from that folder, so only the add-on's start-up step can touch it, and only
to copy the integration in. This protection depends on AppArmor, which Home Assistant OS and
supported installations enforce; if it is not in force, the add-on's log says so at every start
(`WARNING: AppArmor is not enforcing this add-on's profile`).

## The Home Assistant integration

The add-on announces itself to Home Assistant. After it starts, go to **Settings → Devices &
services**: openGym shows up as discovered. Select **Add** to set it up; there is nothing to
type. The dialog names the add-on that announced itself: accept it only for the openGym add-on
you installed. From then on the integration listens to that add-on only; an announcement from
any other add-on changes nothing.

- **There is no token to copy.** The add-on is set up by discovery, and on Home Assistant OS you
  cannot read its token file anyway. If the integration ever says openGym rejected its token (for
  example after you reinstalled the add-on), restart Home Assistant: on start it reads the
  add-on's current announcement, and the integration reloads itself with that token. Restarting
  only the add-on usually does not help: it announces the same token as before, and Home
  Assistant ignores a repeat. A reinstalled add-on announces its new token by itself when it
  starts; if the error stays after that, restart the add-on once, then Home Assistant.
- **Reinstalled openGym from a different add-on repository?** Home Assistant sees that as a
  different add-on. Delete the openGym integration (**Settings → Devices & services → openGym**),
  then add the new one when it shows up as discovered. Restart Home Assistant if it does not.
- **Adding openGym by hand** (host, port and token) is only for an openGym gateway that runs
  outside Home Assistant.

Each openGym profile becomes a device with these sensors, refreshed every minute:

| Sensor | Shows |
| --- | --- |
| Body weight | The latest weigh-in, in the profile's unit. Kept as long-term statistics, so it graphs like any other Home Assistant sensor. |
| Last workout | When the latest workout ended. Its `records` attribute lists the personal records set in it. |
| Workouts this week | Workouts since the start of this week. |
| Workouts last 7 days | Workouts in the last 7 days. |
| Today's routine | The routine planned for today, or `Rest day`. |

Each profile also gets a **Workout in progress** binary sensor. It is on while that person has a
workout open in openGym, and its `started_at` attribute says when the workout started. It shows
only that, the same as openGym's own admin list shows: never the routine, the exercise or the
sets. openGym counts a workout as in progress while the workout screen is open and checking in
(every 20 seconds). Home Assistant keeps a request open at the add-on, so the sensor turns on
within a few seconds of the workout starting. It turns off within about a minute of the workout
being finished. A phone that locks between sets stops checking in too, so without a finished
workout the sensor stays on for another 10 minutes, and turns off then if the app has not come
back. That is also how long it takes when a workout is thrown away. With an older add-on the
sensor still works, from the regular once-a-minute update.

The sensor and its `started_at` are visible to anyone who can see entities in Home Assistant, like
every openGym sensor. In openGym itself, who is training now is shown to admins only: if that
matters in your household, keep it in mind before putting the sensor on a shared dashboard.

```yaml
automation:
  - alias: "Gym lights on when a workout starts"
    triggers:
      - trigger: state
        entity_id: binary_sensor.alex_workout_in_progress
        to: "on"
    actions:
      - action: light.turn_on
        target:
          entity_id: light.garage_gym
```

A new household member's device appears on its own once they have opened openGym.

### Actions

Every Home Assistant user can run these actions, for any profile: Home Assistant has no
per-user permissions for actions.

**`opengym.log_body_weight`** records a weigh-in, for example from a smart scale.

| Field | |
| --- | --- |
| `profile` | The profile's id, or its exact name (not case-sensitive). |
| `weight` | The measured weight. openGym converts it to the profile's own unit. |
| `unit` | `kg` or `lb`, required. For a scale sensor, use the unit the sensor shows: Home Assistant does not convert weight sensors to your unit system. |
| `date` | Day of the weigh-in. Defaults to today in Home Assistant's time zone. |

A profile keeps one weigh-in per day, so a second one on the same day replaces the first. The
person has to have logged something in openGym (a workout, a weigh-in or any setting) before Home
Assistant can log weight for them: opening the app alone does not create their data yet.

**`opengym.get_summary`** returns every profile's body weight, last workout, workout counts and
today's routine (or just one, with `profile`). Use it in a script with `response_variable`.

**`opengym.get_gyms`** returns each profile's gyms (openGym's equipment profiles, under
**Settings → Equipment**): which is active, and each one's equipment, machines, plates,
dumbbells, bars and machine stacks. It needs a `response_variable`.

**`opengym.set_gym`** makes a gym the active one, as picking it in openGym does: its plates,
dumbbells, bars and stacks are loaded with it.

| Field | |
| --- | --- |
| `gym` | The gym's id, or its exact name (not case-sensitive). |
| `profile` | The profile's id or name. May be left out when there is only one profile. |

openGym and its AI Coach limit exercises to the active gym's **equipment** only while the
equipment filter is on (`equip_filter_on` in both responses). `set_gym` does not turn it on or
off. An openGym app that is open picks the switch up the next time it syncs.

### Let Home Assistant's assistants see and switch gyms

Assistants use scripts, not actions. Add these two, then expose them under **Settings → Voice
assistants → Expose**. The `description` is what the assistant reads.

```yaml
script:
  opengym_get_gyms:
    alias: "openGym: list my gyms"
    description: >-
      Lists the openGym gyms, which one is active, and the equipment, machines and weights at
      each. Call this before planning a workout.
    sequence:
      - action: opengym.get_gyms
        response_variable: gyms
      - stop: done
        response_variable: gyms
  opengym_set_gym:
    alias: "openGym: set my gym"
    description: Switches the active openGym gym, by name, to where the user is training.
    fields:
      gym:
        description: The gym's name
        required: true
        selector:
          text:
    sequence:
      - action: opengym.set_gym
        data:
          gym: "{{ gym }}"
        response_variable: result
      - stop: done
        response_variable: result
```

With more than one profile, add `profile:` to both actions' data. The same actions work in
automations, for example `opengym.set_gym` when your phone arrives at a zone.

### Event

**`opengym_workout_completed`** fires when a profile logs a new workout, within about a minute.
Its data: `profile_id`, `profile_name`, `date`, `routine_name`, `duration_min`.

It fires once per workout, and not for workouts that already existed when the integration
started, or for an older workout that is the latest again because a newer one was deleted. When
Home Assistant has seen no earlier workout for a profile, the workout must have ended in the last
24 hours (without an end time: be dated today or yesterday), so history imported from another
app is not announced.

**`opengym_personal_record`** fires together with `opengym_workout_completed` when openGym marked
personal records in that workout (the trophy the app shows when you finish). Its data:
`profile_id`, `profile_name`, `date`, `routine_name` and `records`, a list with one entry per
exercise: `exercise_id`, `name`, `weight` and `reps` (the heaviest working set, or null when the
exercise has none with a weight) and `unit` (the profile's, `kg` or `lb`).

```yaml
automation:
  - alias: "Celebrate a personal record"
    triggers:
      - trigger: event
        event_type: opengym_personal_record
    actions:
      - action: notify.mobile_app_my_phone
        data:
          title: "New record!"
          message: >-
            {{ trigger.event.data.profile_name }}:
            {% for r in trigger.event.data.records -%}
              {{ r.name }}{% if r.weight is not none %} {{ r.weight }} {{ r.unit }} × {{ r.reps }}{% endif %}{{ ', ' if not loop.last }}
            {%- endfor %}
```

### Calendar

Each profile also gets a calendar, **`<name>` Training** (for example
`calendar.alex_training`), shown in Home Assistant's Calendar panel and usable in dashboards and
by assistants:

- **Planned sessions** are all-day events named after the routine, with its exercises in the
  description. They follow openGym's own schedule, the same rules as its reminders and its
  calendar feed: your weekly plan, days you changed by hand, rest days, and a coach week or
  rotation's next session. They cover the same days as openGym's feed, the past week and the
  next eight weeks; a rotation's floating session shows on today only, since it has no fixed day
  after that.
- **Finished workouts** are private unless you share them. Everyone with a Home Assistant
  account can see every profile's calendar, so your workouts appear on yours only when you
  turned on openGym's own calendar feed with finished workouts included (in openGym, Settings →
  Integrations → Calendar feed). Then, as in that feed, the workouts of the last 90 days are timed
  events, "✓ Push A", with the number of sets and the exercises, and a past day you trained shows
  the workout instead of the plan. Turning the feed off, or leaving finished workouts out of it,
  removes them from Home Assistant too (the calendar's state within about a minute), and a past
  day shows its plan again. Turning them on shows in the calendar view at once and in its state
  after the next change to that profile, or the next day.

The calendar is on during today's planned session (and while a finished workout's time runs).
Ask an assistant "what am I training
tomorrow?", or list the week in an automation:

```yaml
action: calendar.get_events
target:
  entity_id: calendar.alex_training
data:
  duration:
    days: 7
response_variable: week
```

### Example: log weight from a smart scale

```yaml
automation:
  - alias: "Log my weigh-in in openGym"
    triggers:
      - trigger: state
        entity_id: sensor.bathroom_scale_weight
        # Only a new reading: not the scale coming back from "unavailable" or
        # "unknown" (a restart, a reload, a failed cloud poll) with its old
        # value, and not a change to its attributes alone.
        not_from:
          - unavailable
          - unknown
    conditions:
      # A number, in a unit openGym takes.
      - condition: template
        value_template: >-
          {{ trigger.to_state.state | is_number
             and trigger.to_state.attributes.unit_of_measurement in ['kg', 'lb'] }}
    actions:
      - action: opengym.log_body_weight
        data:
          profile: Alex
          weight: "{{ trigger.to_state.state | float }}"
          unit: "{{ trigger.to_state.attributes.unit_of_measurement }}"
```

### Example: a notification when a workout finishes

```yaml
automation:
  - alias: "Tell me when a workout is done"
    triggers:
      - trigger: event
        event_type: opengym_workout_completed
    actions:
      - action: notify.mobile_app_my_phone
        data:
          title: "Workout logged"
          message: >-
            {{ trigger.event.data.profile_name }} finished
            {{ trigger.event.data.routine_name or 'a workout' }}
            {%- if trigger.event.data.duration_min %} in {{ trigger.event.data.duration_min }} min{% endif %}.
```

Replace `sensor.bathroom_scale_weight`, `Alex` and `notify.mobile_app_my_phone` with your own.

## AI Coach

openGym's AI Coach designs a training plan and revises it from what you log. It is off until the
admin turns it on in **Admin dashboard → AI Coach**.

- **Works:** the providers that take an API key and are reached over the network: Anthropic,
  OpenAI, Google Gemini, or an OpenAI-compatible endpoint (such as a model server on your own
  network).
- **Not supported in the add-on:** the providers that run a program inside the container
  (Claude through the Agent SDK, and Codex). openGym only runs those when its server runs as
  root so it can hand each job to a separate user, and this add-on never runs openGym as root.

Provider API keys are stored with your data, encrypted with the add-on's own secret.

### The Coach button

Opened from the Home Assistant sidebar, openGym shows a **Coach** button above the tab bar once the
Coach is set up, unless you switched the AI Coach off in **Settings → Modules**.

- On the main screens and in the routine editor it opens the Coach chat. From a routine, the chat
  box starts with that routine's name. It is not sent until you send it, and the routine is already
  saved (openGym saves every change as you make it).
- During a workout it opens **Ask the Coach** for the exercise you are on, to swap it, cut sets and
  so on. The round button beside it opens the chat. In the Focus layout it goes through the swap
  picker, with **Machine’s taken** already picked: tap another reason if that is not it.
- The add-on adds this button; it is not part of openGym. It is not there with direct access (your
  own address) or in the phone apps, and it is in English whatever your language. After an openGym
  update it might only open the chat, or not show: openGym's own Coach button and menu entry are
  always there.

### Coach memory and persona

Each person can give the Coach longer notes to keep, and, if they want, a persona to coach them by.
In the Coach chat, tap the **Coach memory** button in the header (beside ⋯):

- **Memory** (`MEMORY.md`, up to 8,000 characters): what the Coach should always know about you.
  For example "left shoulder impingement since 2024; no overhead pressing above 40 kg", "I travel
  every other week, hotel gym only", or "that deload felt too easy". Markdown is fine. This is
  separate from openGym's own Coach profile and its "Remember this" notes, which stay as they are
  (and are still limited to 600 characters); the add-on does not copy those into the memory.
- **Persona** (`SOUL.md`, up to 4,000 characters): how the Coach should coach you: tone,
  priorities, how hard to push, what never to suggest. It is used only while **Use a persona
  (SOUL.md)** is on; it is off at first, and turning it off keeps the text. The first time you turn
  it on with nothing written, a short starter persona is filled in to edit before you save.

To keep something the Coach said, tap **Save to memory** under that answer. A small editor opens
with the answer (or the part of it you selected), at most 600 characters: cut it down to the one
fact worth keeping, then **Save**. It is added to Memory as a dated line under **Saved from Coach
chats** (the date is UTC), and the same note is not added twice. When Memory has no room left
(8,000 characters), nothing is changed: open **Coach memory**, remove what is no longer true, and
save the note again. Like the rest of Memory, a saved note is sent to the AI provider with later
Coach requests.

openGym's own rules come first: the persona is followed only where it does not conflict with them,
and whatever it says, every Coach answer is still checked by openGym before you can apply it (an
unknown exercise, an impossible plan or a change openGym does not allow is still refused).

**Privacy.** Both documents are sent, with every Coach request of that profile, to whichever AI
provider the Coach uses (Anthropic, OpenAI, Gemini, a compatible endpoint, or Home Assistant's AI
and the AI Task entity it uses), together with the training data the Coach already gets. Write
nothing there you would not send to that provider. Through openGym, only the person signed in to a
profile can read or change its documents: other profiles and the openGym admin cannot. Anyone with
access to the add-on's files can read them (a Home Assistant administrator who opens a backup, or
someone with access to the host), as with the rest of your training data. They are included in
Home Assistant backups of the add-on. Deleting a profile in openGym deletes its documents too, within an hour.
Withdrawing the Coach's data-sharing agreement or using the Coach's own "forget" does not: to remove
them, empty both tabs and save.

The editor works from the Home Assistant sidebar and, with direct access (`external_url`), once you
are signed in to openGym. It is not in the openGym phone apps. Like the Coach button it is added
by the add-on, in English, and after an openGym update it might not show until the add-on catches
up; your documents are kept.

### Use Home Assistant's AI

Turn on **AI Coach uses Home Assistant** (`coach_uses_home_assistant`) and restart the add-on. The
Coach is switched on and answers with Home Assistant's **AI Task** entities: there is no API key or
address to enter.

You need the openGym integration set up (from this add-on version, so restart Home Assistant after
the update), Home Assistant 2025.7 or newer, at least one AI integration with an AI task (OpenAI,
Google, Anthropic, Ollama and others), and an admin profile in openGym. Then open **Admin
dashboard → AI Coach → Test the Coach**. Right after a restart it can take a minute before Home
Assistant connects.

- The Coach uses your **preferred** AI Task entity. To use another, pick it as the model in the
  Coach settings.
- **A backup AI** is optional: **Settings → Devices & services → openGym → Configure → Backup AI
  for the Coach**. It is asked when the first AI fails, is not available or has not answered in 5
  minutes. Pick an entity from another provider: two models at one provider are usually down
  together. The training data then goes to the backup as well, so each person is asked to agree to
  it the next time they open the Coach; until they do, only the first AI is asked for them. The
  add-on log says each time the backup was asked.
- If the Coach says Home Assistant is **still running an older openGym integration**, restart Home
  Assistant: the add-on has updated the integration's files, but Home Assistant loads them only at
  a restart.
- **Where your data goes:** to whichever AI that entity uses; if it is a cloud service, the
  training data goes to that service, at its price. openGym itself does not ask about this path
  (it only sees the add-on, at `127.0.0.1`, and treats that as local), so **the add-on asks
  instead**: the first time a person opens the Coach, from the Home Assistant sidebar or (with
  direct access) on openGym's own address, a banner under the Coach's name says where the training
  data goes, naming the AI Task entity and the integration behind it, with **Accept**, **Reject**
  and **Details** (everything that is sent). The answer is kept for the profile on every device.
  After **Reject** the banner says the Coach is off and keeps an **Accept** button. Until that
  profile accepts, **none
  of its Coach requests leave openGym**, automatic reviews included: the Coach says its AI "is
  having an outage", and a scheduled review is tried again every 15 minutes (refused at once,
  nothing sent) so it runs soon after the person agrees. **After updating to this version every
  person has to open the Coach once and agree**; the add-on log says how many have, and names
  the profile id of a request it held back (at most once an hour per profile). Each request is
  pinned to the exact entity agreed to: if Home Assistant switches to another entity or
  integration, nothing runs on it until each person agrees again, and a yes to one entity is kept
  when someone also agrees to another. **Home Assistant AI** in the Coach chat's **⋯** menu
  shows the answer, where the data goes, and **Withdraw consent**, which
  stops sending at once, including the add-on's own retries of an answer in progress.
  **Test the Coach** needs nobody's agreement: it sends a fixed sentence and no one's data.
- **Answers are checked by the add-on.** Home Assistant's AI is not told the exact answer format
  the Coach needs, so the add-on checks each answer and, when it is the wrong shape, asks Home
  Assistant up to twice more before passing it on. A Coach request can therefore take a little
  longer, and count as up to three AI tasks.
- **When Home Assistant is away** (restarting, the integration not loaded, no AI Task entity),
  the Coach says the AI is "having an outage" and an automatic review is tried again 15 minutes
  later, instead of being skipped until the next one.
- The model gets the Coach's text only: no tools, and no access to your devices. The one
  exception is the readings you choose yourself (below).
- openGym's output-length setting has no effect; the AI integration's own limits apply.
- Turning the option on replaces the Coach's current provider, and turning it off puts that back.
  If you pick another provider in openGym afterwards, it stays. An OpenAI-compatible endpoint of
  your own **with a key** is never replaced (openGym would delete the key); the add-on log says so.

#### Tell the Coach how you slept

The Coach can be given the current readings of entities you pick, such as sleep duration or
score, resting heart rate, HRV, steps or a readiness score, so it can say "you slept five hours,
take the lighter day". Open **Settings → Devices & services → openGym → Configure → Home
Assistant readings for the AI Coach**, choose a profile, and pick its entities. Nothing is sent
until you do.

- **Each profile has its own list.** A Coach request carries the readings picked for the profile
  that asked, and never another profile's: your partner's plan does not get your sleep data. A
  profile with no list gets none. If the add-on cannot tell whose request it is (an add-on older
  than the integration, for example), nothing is added.
- **These readings are sent to whichever AI your AI Task entity uses**, with every Coach request
  of that profile, together with the rest of the Coach's text. If that is a cloud service, so is
  this.
- Only the entities you pick are read, and only their value, unit, name and how long ago they
  changed (at most 20; unavailable ones are left out). Nothing else from Home Assistant is sent.
- A disabled or deleted profile gets nothing, whatever its list says.

## Rest timer in Home Assistant

Create a **Timer** helper named `opengym_rest` (Settings → Devices & services → Helpers), so its
entity id is `timer.opengym_rest`. While openGym is open from the sidebar, each rest starts,
pauses and cancels that timer, and Home Assistant counts it down even if the phone locks. If the
connection to Home Assistant drops, the page catches up with the time left once it is back. For a
notification when the rest is over:

```yaml
triggers:
  - trigger: event
    event_type: timer.finished
    event_data:
      entity_id: timer.opengym_rest
actions:
  - action: notify.mobile_app_your_phone
    data:
      message: Rest's over. Next set!
```

## Ask Home Assistant's assistant about your training

The integration gives Home Assistant's conversation agents openGym tools of their own. Nothing to
turn on in the add-on: in your conversation agent's settings (for example **Settings → Voice
assistants → your assistant → conversation agent**), under the tools or "control Home
Assistant" choice, select **openGym**. The tools then act for **the person speaking**:

- get my training summary: today's routine or rest day, the last workout, workouts this week and
  in the last 7 days, the latest body weight;
- log my body weight (kg or lb, today or a date you say);
- list my gyms and switch my active gym.

Nothing else: they cannot delete or change routines, and there is no way to ask them about
someone else. Home Assistant tells openGym which signed-in user is speaking, and the tools use
that user's own openGym profile (the one made the first time they opened openGym from the
sidebar). So they **only work where Home Assistant knows who is speaking**: the Home Assistant app
or a browser signed in as that person. A shared voice satellite or speaker has nobody signed in,
and there the tools refuse ("openGym cannot tell who is speaking") and do nothing. A person who
has never opened openGym, or whose profile is turned off, is told so and nothing happens.
Everything the tools return is sent to whichever AI provider the agent uses.

### Shared voice devices: openGym (shared device)

A second, separate choice, **openGym (shared device)**, is for a voice device nobody is signed in
on, such as a voice satellite in the kitchen. Someone signed in still only ever reaches their own
profile through it, whatever name, PIN or device is involved.

**Out of the box it does nothing.** A spoken name is not proof of identity, so the owner decides,
under **Settings → Devices & services → openGym → Configure → Shared voice devices**, who a shared
device may act for. Until something is set there, every request from a shared device is refused
with a message saying where to set it. There are three settings; use the strongest one that fits:

- **Tie a voice device to one person.** That device then always acts for that profile: it does
  not ask who it is, ignores any name it hears and asks no PIN. Best for a device in someone's own
  room. It protects against someone *naming* another person; it does not protect against someone
  else walking up to that device, who then acts as its person. Only Home Assistant voice devices
  (assist satellites) can be tied, because only they tell openGym which device is speaking.
- **Choose who can be named.** On a device that is not tied, the tools act only for the
  profiles picked here, and the assistant is only ever told the names that were picked, never
  anyone else's (nor whether anyone else is training). **Anyone who can speak to the device can
  read the summary of, log weigh-ins and switch gyms for, any picked profile, by saying its name
  or, as below, without saying it.** Pick only people who are fine with that, or give them a
  PIN.
- **A PIN (4 to 8 digits) for a picked profile.** The assistant then asks for it, and the tools
  act for that person only with the right PIN, on every request, reads included. After 5 wrong
  PINs for a person (from any device), no PIN is accepted for them for 10 minutes. The assistant
  is told never to say a PIN back. **A PIN is a convenience, not a strong secret:** said aloud, it
  can be overheard by anyone in the room; it passes through whichever AI provider the agent uses
  and the conversation history; Home Assistant writes it to its log if you turn on debug logging
  for conversations; and it is stored in Home Assistant's configuration (openGym leaves it out of
  its diagnostics and never logs it). **A PIN once said stays in the assistant's conversation for
  about 5 minutes after the last thing said to that device** (Home Assistant keeps a voice
  device's conversation until it has been idle for 5 minutes, `CONVERSATION_TIMEOUT` in Home
  Assistant 2026.10), so the assistant can pass it again for someone who speaks to the same
  device right after, without them saying it. Where that matters, tie the device to the person,
  or use the per-person **openGym** choice above: both are the stronger option.

**How a device that is not tied decides who it is for**, in this order, among the picked
profiles only:

1. **A name you say** ("log 80 kg for Alex"): the profile with exactly that name (capital letters
   aside). It always wins over the rest. A name that matches none of the picked profiles, or more
   than one, changes nothing and the assistant asks again.
2. **Whoever is working out right now**, if you said no name and exactly one picked person is
   training at that moment (openGym is asked when you speak, not from the minute-old sensor). If
   two or more picked people are training, it does not guess: the assistant asks which of them
   ("Alex or Sam?").
3. **The only picked person**, if exactly one profile is picked.
4. Otherwise the assistant asks "Who is this for?".

**Steps 2 and 3 only answer questions on their own.** A change they would decide (logging a
weigh-in, switching the gym) is not made on the first try: the assistant is told whom it would
be for ("This would log 80.2 kg for Alex, who is working out") and asks you to confirm, and it
is saved once the request names that person. A name you say, a tied device or a signed-in person
saves at once.

The assistant says back whom it acted for ("Logged 80.2 kg for Alex"). If
openGym cannot tell who is training (an older add-on, or it does not answer in time), that step
is skipped; the request is never refused for it. **Context only stands in for the name, never for
a PIN:** if the person it lands on has a PIN, the assistant asks for that person's PIN first.

Changes apply at once, without restarting anything. Nothing on a shared device can delete
anything, whatever is set.

**VoIP phones.** A phone connected through Home Assistant's Voice over IP integration speaks as
Home Assistant's built-in "Voice over IP" account, not as a person. On the shared-device choice
that account counts as nobody signed in, so the phone follows the rules above like any other
voice device: tie it to one person, or use the picked names and PINs. It never stands for a
profile of its own. On **openGym** (per person) a phone is refused with "you have no openGym
profile".

**Known limit: other Home Assistant service accounts.** Home Assistant Cloud (the path Alexa and
Google Assistant use) and other built-in accounts act as an account, not as a person, and not
from a voice device. Such a request is refused and nothing happens, even when names are picked
above: on the shared-device choice with "this request came from a Home Assistant service
account", on **openGym** with "you have no openGym profile".

### Which one: these tools or Assistant access

| | openGym tools (above) | [Assistant access](#home-assistants-own-assistant) |
|---|---|---|
| Acts for | the person speaking; on a shared device, the person it is tied to, or a name you allowed (optionally with a PIN) | one fixed profile, whoever speaks |
| Can do | read the summary, log a weigh-in, list and switch gyms | upstream's fuller set: routines, plans, workouts, body weight, exercises, and **deleting routines** |
| Deletes anything | no | yes, routines |
| Needs | the openGym integration only | the add-on option and Home Assistant's Model Context Protocol integration (2026.12+) |

Both can be given to the same agent; they are independent.

## MCP (AI assistants)

openGym can hand its tools to an AI assistant over **MCP**: read your routines, workouts and body
weight, and, with a token that allows it, log a workout you describe. The add-on runs openGym's
own MCP-over-HTTPS server itself, so there is nothing extra to install.

1. In openGym, open **Settings → Integrations → API tokens** (or **Use your subscription** to sign
   a hosted assistant in with openGym instead of a key) and make a token. Tick only what it may see
   or change; it is shown once and can be revoked there.
2. Point the assistant at `http://<add-on hostname>:8099/mcp` with the header
   `Authorization: Bearer ogt_…`. Any client that speaks MCP over HTTP works. Another Home
   Assistant add-on reaches that host name directly (find it under **Settings → Add-ons → openGym →
   Info**); a machine on your network needs port 8099 mapped and `external_url` set, as above.

The endpoint is the **one** openGym route reachable without Home Assistant's sign-in, because it
authenticates every request with its own scoped token. It holds no data and no secret, and
openGym's own UI and API are unaffected by it. Everything the tools return is sent to whichever AI
provider the assistant uses.

### Home Assistant's own assistant

Turn on `assistant_access` to let Home Assistant's conversation agents use openGym's tools. You
do not make or copy any token or address. It needs Home Assistant 2026.12 or newer.

1. On the add-on's **Configuration** tab, turn on **Assistant access** (and, if it should not be
   the only or the admin profile, name one in **Assistant profile**). Save and restart the add-on.
2. In Home Assistant, **Settings → Devices & services**: openGym is offered as a discovered
   **Model Context Protocol** server. Select **Add** and confirm.
3. Select openGym's tools in your conversation agent's settings.

**What they can do:** read the profile's routines, weekly plan, programme, workouts and body
weight, search exercises, and create, change and **delete** routines and create custom exercises.
They cannot log workouts or weigh-ins, and see no notes, measurements or photos.

**Who can use it:** anyone who can talk to a conversation agent you gave these tools, always for
that one profile. Everything the tools return is sent to whichever AI provider the agent uses.

The add-on makes the token itself, shown in that profile's openGym under API tokens as
**Home Assistant (add-on)**. If it is revoked there, or ended by **Sign out everywhere**, the
add-on makes a new one and tells Home Assistant: **to stop access, turn the option off**, not the
token. Off (and restarted) revokes the token and removes openGym from Home Assistant again. If no
profile exists yet, openGym is offered once someone has opened it. Changes can take about half a
minute to arrive. If Home Assistant asks you to re-authenticate the entry after a token changed,
reload it, or delete it and add the rediscovered one.

openGym's MCP tools cover training, plans and body weight; for gyms use the
[scripts](#let-home-assistants-assistants-see-and-switch-gyms).

## Updates

Each new openGym release reaches this add-on on its own. Within the hour, the add-on's
repository tests the release against everything the add-on relies on and, if it passes,
publishes it as the add-on's next version. The Changelog tab names the openGym release and
links to what is new in it. Home Assistant shows the update within about three hours, and
updating rebuilds the add-on on your machine from that release. Turn on **Auto update** above
to have it happen unattended: Home Assistant then installs a version once it is a day old,
after taking a backup.

## Backups and where your data lives

Everything openGym keeps is in the add-on's own data folder, which Home Assistant backups
include:

- `/data/opengym`: every profile, passkey and workout history, the admin's activity log
  (sign-in times), the AI Coach settings, and photos and videos of your own exercises
  (`uploads/`, usually the largest part).
- `/data/gateway`: the token the Home Assistant integration uses, and, with `assistant_access`, the assistant's token; with `coach_uses_home_assistant`, the Coach's key.
- `/data/coach-memory`: each profile's Coach memory and persona (`MEMORY.md`, `SOUL.md`) and
  whether the persona is on.

Backups are taken while openGym keeps running. A backup holds everyone's training data and
sign-in history, so keep it somewhere you trust. Each person can also export their own data from
openGym: **Settings → Data & backup**.

## Limitations

- **No offline mode in the sidebar.** The panel is served through Home Assistant, so openGym
  needs a connection there. To train without signal, use the phone app (it keeps its own copy and
  syncs later).
- **Delete account re-creates an empty profile** for a Home Assistant user on their next visit.
  Use **Disable account** (see [Signing out](#signing-out)).
- **Passkeys cannot be created inside the Home Assistant panel**, and a profile made on the
  direct address cannot be joined to a Home Assistant profile.
- **Photos and videos upload from the sidebar at openGym's usual sizes** (videos up to 100 MB).
  Home Assistant holds an ordinary upload in memory and refuses anything over 16 MiB, so the
  add-on streams uploads instead: a small script it adds to openGym's page sends them in the one
  form Home Assistant streams, and the add-on hands them to openGym unchanged. Nothing changes
  on direct access.
- Inside the sidebar, openGym shares Home Assistant's address, so a security bug in openGym could
  reach Home Assistant. That is true of every add-on with a sidebar panel; keep the add-on
  updated.

## Licence

- openGym is free software by Duarte Santos, licensed under the AGPL-3.0. Its source is at
  <https://github.com/DuarteSantos8/openGym>. This add-on (its packaging, the small patches it
  applies to openGym, the sign-in gateway and the Home Assistant integration) is AGPL-3.0 as
  well: <https://github.com/Amantux/opengym-ha>.
- The exercise photos and animations are **not** covered by the AGPL. They are licensed to
  openGym by Gym visual (gymvisual.com) strictly for use within openGym. That is why this add-on
  is built on your device from the official openGym images instead of being downloaded as a
  ready-made image: nobody but openGym distributes them.
