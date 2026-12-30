# Changelog

## Unreleased

- Home Assistant now holds the model of where you train and what is there — your locations and their equipment — together with the rule that decides which exercises a location actually offers. The location sensor and the exercise list that use it come with the same release.
- Under the integration's **Configure → Locations & equipment** you can now name your locations, say which zone locates each one, and list the equipment there with what it loads and the capability tags it carries. Nothing is saved until you choose **Save and close**, so a half-filled list never reaches Home Assistant, and a location cannot be removed while equipment would be left behind. The new action `opengym.set_inventory` does the same from an automation: it stores the whole list you send and answers with what it stored, ids included.
- The new action `opengym.list_exercises` answers with the exercises you can do at one of your locations: openGym's whole catalogue, or only the ones the equipment you listed there can do. It asks openGym for its catalogue on every call, and it fails saying the catalogue is not available yet instead of answering with an empty list — openGym's current release does not serve one.
- A new **Current location** select records where you are training now; `opengym.set_location` does the same from an automation. A new **Equipment at current location** sensor counts the equipment you listed there, and both follow the choice. It is kept across restarts, and choosing **No location** (or leaving the action's location empty) clears it.
- New event `opengym_location_entered` when you arrive at one of your locations: the integration watches the zone each location names and fires once per visit — however many people or devices arrive — for your automations, like the garage door or the kettle. Leaving and coming back fires again. It never changes your current location and never starts a workout.

## 0.7.4

- The question whether the Coach may use Home Assistant's AI is now a banner under the Coach's name, with **Accept**, **Reject** and **Details**, instead of a sheet and a button that covered the title. Your answer is kept on every device. After **Reject** the banner says the Coach is off and lets you accept later. If you already agreed, nothing is asked again. To change your answer, open the Coach chat's **⋯** menu and tap **Home Assistant AI**.
- In the Home Assistant app on an iPhone, openGym no longer leaves an empty band at the top and bottom of every screen.

## 0.7.3

- **Security:** the add-on now runs on Node.js 26.15.1, which fixes a critical flaw in how Node.js reads JSON (CVE-2026-143945). openGym itself is still 1.4.7. Please update soon, above all if you have turned on direct access.

## 0.7.2

- Home Assistant no longer logs "Error getting tools from LLM platform opengym" each time someone talks to one of its conversation agents. The openGym tools those agents use are unchanged. Restart Home Assistant after the update to load it.

## 0.7.1

- The rest timer in Home Assistant (`timer.opengym_rest`) no longer starts by mistake, or shows "Failed to perform the action timer/start. connection lost", when a phone wakes up during or after a rest. If the connection drops just as a rest starts or is skipped, openGym now tries again with the time that is left.
- **Workout in progress** no longer turns off when the phone locks between sets. It stays on until the workout is finished, or for 10 minutes after openGym last heard from the app.

## 0.7.0

- The AI Coach on Home Assistant's AI can have a **backup AI**: under the openGym integration's **Configure → Backup AI for the Coach**, pick a second AI Task entity, best from another provider. It is asked when the first one fails, is not available or has not answered in 5 minutes. Off unless you pick one. The training data then goes to the backup too, so each person is asked to agree to it when they next open the Coach.
- After an add-on update, the Coach now says plainly that Home Assistant needs a restart to load the updated integration, instead of asking you to set a preferred AI Task entity that is already set.

## 0.6.0

- In the Coach chat, **Save to memory** under a Coach answer keeps it (or the part you selected, cut down to what matters) as a dated note in Coach memory, so you do not have to retype it. Like the rest of memory, it is sent to the AI provider with later Coach requests.
- The AI Coach can keep longer notes about you and, if you want, coach you by a persona you write. In the Coach chat, tap **Coach memory**: **Memory** holds up to 8,000 characters the Coach always knows (injuries, schedule, equipment, what worked), and **Persona** up to 4,000 characters on how to coach you, used only while you turn it on. Both work with every Coach provider, including Home Assistant's AI, and are sent to that provider with each Coach request. Other profiles and the admin cannot see them in openGym. See the documentation.
- The AI Coach on Home Assistant's AI can now see readings you choose, such as sleep, resting heart rate or steps, so it can suggest a lighter day after a short night. Each profile has its own list, picked under the openGym integration's **Configure**, and a Coach request gets only the readings of the profile that asked. Off unless you pick some. The readings go to whichever AI your AI Task entity uses.
- Each profile gets a Home Assistant calendar of its planned sessions (from openGym's own schedule), so dashboards and assistants can answer "what am I training tomorrow?". Finished workouts of the last 90 days appear only for someone who shares them in openGym's own calendar feed (Settings → Integrations → Calendar feed), since everyone in Home Assistant can see every profile's calendar. See the documentation.
- New **Workout in progress** binary sensor for each profile, with when the workout started, for automations like gym lights or music. It turns on within a few seconds of a workout starting, and off within seconds when the workout is finished or closed. It shows only that someone is training, never what. See the documentation.
- New event `opengym_personal_record` when a finished workout sets personal records, with each exercise, weight and reps. The Last workout sensor lists them too. See the documentation.
- Home Assistant's conversation agents can use new **openGym** tools that act for the person speaking: hear your training summary, log your body weight, and list or switch your gym. They never delete anything and only work where Home Assistant knows who you are (the app or a signed-in browser). See the documentation.
- A separate **openGym (shared device)** choice is for a voice device nobody is signed in on. It does nothing until you set it up under the openGym integration's **Configure → Shared voice devices**: tie a voice device to one person, choose who may be named on a shared device, and optionally give them a PIN. When you say no name, it acts for the one of them who is working out right now (or the only one you chose) and asks "Who is this for?" otherwise; a PIN is still asked for. The documentation explains what each protects against.
- On a shared voice device, a weigh-in or gym switch for someone openGym picked from context (whoever is working out, or the only person you chose) is no longer saved straight away: the assistant first checks it is for them, and saves once that person is named. Questions are still answered at once.
- Phones connected through Home Assistant's Voice over IP work with **openGym (shared device)** like any other voice device: tie one to a person, or use the names and PINs you chose. They were refused before.
- **After this update, each person must open the Coach once and agree** (from the Home Assistant sidebar, or on openGym's own address with direct access) before their Coach runs through Home Assistant's AI again; until then their Coach, including automatic reviews, sends nothing and is retried every 15 minutes. The add-on log says how many have agreed.
- With **AI Coach uses Home Assistant**, each person is now asked before their training goes to Home Assistant's AI: the first time they open the Coach from the sidebar, a sheet names the AI and the integration behind it. Nothing of theirs is sent until they agree, they are asked again if Home Assistant switches to another AI, and the **Home Assistant AI** button on the Coach screen lets them withdraw. openGym did not ask on this path before.
- The Coach on Home Assistant's AI gets answers in the right shape more often: the add-on checks each answer and asks Home Assistant again (up to twice) when it does not fit, and an answer cut off mid-way is reported as such.
- When Home Assistant is restarting or its AI is unavailable, an automatic Coach review is now tried again 15 minutes later instead of being skipped until the next one, and the Coach says to try again in a little while.

## 0.5.1

- Maintenance release; no user-visible change.

## 0.5.0

- In a workout the Coach button now sits beside the exercise’s ⋯ instead of floating over the page. The separate chat button is gone there; it stays on the other screens.
- Create a Timer helper `timer.opengym_rest` and the rest countdown drives it, so Home Assistant automations can react when a rest ends. See the documentation.

## 0.4.0

- A **Coach** button is now on the main screens, the routine editor and the workout, when you open
  openGym from the Home Assistant sidebar and the AI Coach is set up. In a workout it opens **Ask
  the Coach** for the exercise you are on, and the small chat button beside it opens the chat. In a
  routine, the chat box starts with the routine's name; nothing is sent until you send it. English
  labels only.

## 0.3.0

- New **AI Coach uses Home Assistant** option: openGym's Coach answers with Home Assistant's AI
  Task entities, with no API key or address to enter. Needs the openGym integration updated (restart
  Home Assistant) and Home Assistant 2025.7 or newer.
- New **Assistant access** option: turn it on and openGym shows up in Home Assistant as a
  discovered Model Context Protocol server, with no token or address to copy. Assistants can read
  one profile's training and body weight and manage its routines. Needs Home Assistant 2026.12
  or newer.
- The **Assistant token** option and its secret link are gone. If you added that link to Home
  Assistant, delete that Model Context Protocol entry and revoke the token you made in openGym.

## 0.2.0

- Gyms in Home Assistant: the new `opengym.get_gyms` and `opengym.set_gym` actions show each
  profile's gyms and equipment and switch the active one, as picking it in openGym does. Use them
  from scripts so Home Assistant's assistants can plan for where you are.
- New optional **Assistant token** option: a secret link to openGym's MCP server for Home
  Assistant's Model Context Protocol integration, which can only be given a web address.

## 0.1.8

- openGym 1.4.7 ([what's new](https://github.com/DuarteSantos8/openGym/releases/tag/v1.4.7)).

## 0.1.7

- MCP: openGym's MCP-over-HTTPS server now runs in the add-on, so an AI assistant can read your
  training and, with a token that allows it, log a workout you describe. Make a token under
  Settings -> API tokens and point the assistant at `http://<add-on hostname>:8099/mcp`.
- `/mcp` is the one openGym route reachable without Home Assistant's sign-in: it authenticates every
  request with its own scoped token. The rest of the add-on keeps the direct-access-off default.

## 0.1.6

- openGym 1.4.6 ([what's new](https://github.com/DuarteSantos8/openGym/releases/tag/v1.4.6)).

## 0.1.5

- openGym 1.4.5 ([what's new](https://github.com/DuarteSantos8/openGym/releases/tag/v1.4.5)).

## 0.1.4

- openGym 1.4.2 ([what's new](https://github.com/DuarteSantos8/openGym/releases/tag/v1.4.2)).

## 0.1.3

- Maintenance release; no user-visible change.

## 0.1.2

- New openGym releases now reach the add-on on their own: each is tested against everything the
  add-on relies on and, if it passes, released as the add-on's next version within the hour. The
  Documentation tab's new Updates section explains how that reaches you.

## 0.1.1

- Maintenance release; no user-visible change.

## 0.1.0

First release: openGym 1.4.1 as a Home Assistant add-on.

- Open openGym from the Home Assistant sidebar already signed in. Every household member gets
  their own profile the first time they open it, with no account or passkey to set up.
- The first person to open openGym becomes its admin; the add-on log says who.
- The openGym integration is found automatically, and only the openGym add-on that set it up
  can update it later. Each profile gets sensors for body weight, last workout, workouts this
  week and in the last 7 days, and today's routine.
- Log weigh-ins from Home Assistant with `opengym.log_body_weight` (a smart scale, for example;
  give the unit, `kg` or `lb`), read everything with `opengym.get_summary`, and automate on
  `opengym_workout_completed`, which fires for a workout just logged, not for imported history.
- Optional direct access through your own https reverse proxy (`external_url`), for the openGym
  phone app and passkeys. Off by default: without it, only Home Assistant can reach openGym.
- No HACS? Turn on `install_integration` and the add-on installs the openGym integration for
  you. It never overwrites a copy from HACS or one you put there by hand, and AppArmor keeps
  openGym itself away from Home Assistant's configuration folder.
- Photos and videos upload from the sidebar at openGym's own limits (videos up to 40 MB),
  streamed past Home Assistant's 16 MiB limit on ordinary uploads.
- Built on your device from the official openGym images, so the licensed exercise media is
  never re-hosted. Data lives in the add-on's own folder and is included in Home Assistant
  backups, which run without stopping openGym.
