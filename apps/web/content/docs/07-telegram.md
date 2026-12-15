---
id: telegram
label: Telegram
---

<!-- source: README.md (Telegram), packages/cli/src/ui/views/channels.ts, packages/cli/src/channels/telegram-setup.ts, packages/cli/src/commands/channels.ts, packages/cli/src/commands/env-file.ts, packages/core-ts/src/channels/format.ts -->
Tidegap can send task events to a Telegram chat. You can also run commands from that chat. This is a channel. The events, quiet hours, daily summary and the other channels are on [Notifications](#notifications). Set it up in Settings → Notifications, in the `tidegap ui` page or the Mac app. The CLI does the same from a terminal.

### What you get {#telegram-features}

The bot sends a message when a task finishes or fails. It also tells you when a clean window starts and when queued tasks cannot run. A done message has a Result button.

These commands work in the paired chat:

| Command | What it does |
| --- | --- |
| `/queue` | The next 10 tasks, numbered. |
| `/later <n\|id> <1h\|tonight\|tomorrow\|reset [HH:MM]\|HH:MM>` | Run a task later. `HH:MM` is your local time. |
| `/run <n\|id>` | Run a task at the next tick. |
| `/cancel <n\|id>` | Cancel a task. |
| `/result <n\|id>` | The result of a finished task. |
| `/jobs [pause\|resume\|run <n\|id>]` | Recurring jobs, numbered, with the next and the last run in each job's time zone. `pause`, `resume` and `run` act on one job; `run` adds one extra run at the next tick, and the planned run keeps its time. Create and edit jobs on the page. |
| `/help` | This list. |

Task numbers come from the last `/queue`, job numbers from the last `/jobs`. They stay valid for 10 minutes. Run the list again to get new numbers.

### Set up {#telegram-setup}

In the page or the Mac app:

1. Open **Settings**, then **Notifications**. In the page that `tidegap ui` opens, Settings is at the bottom of the sidebar; on a narrow screen it is in the bottom bar. In the Mac app, choose **Notifications and Grid…** in the menu.
2. Open **Telegram** and press **Set up**.
3. Follow the three steps: open @BotFather in Telegram, send `/newbot` and pick a name, then paste the token it sends into **Bot token**. Use a new bot for Tidegap only.
4. Press **Connect**. Tidegap checks the token with Telegram, saves it, sets the bot's description and command menu, and starts pairing. If Telegram refuses the token, the page says so under the field. Tidegap saves the token in `~/.config/tidegap/env` and never shows it again.
5. The page shows a 6-digit code, the `/pair <code>` command, the link and a QR code. **Copy** copies each one; **Open in Telegram** opens the link. Scan the QR code with the phone, or open the link. Telegram opens the bot; press **Start**. The code is valid for 10 minutes; the page counts it down.
6. The page shows **Paired with** and your chat. Press **Send test message** to check it.
7. Optional: press **Download avatar**, then send `/setuserpic` to @BotFather and choose the file. The Bot API cannot set a bot's picture.

Only the page and the Mac app can open these settings. The browser extension cannot.

What the page can show, and what to do:

| The page says | Do this |
| --- | --- |
| Telegram refused this token. | Press **Change token…** and paste the token from @BotFather again. |
| Another program reads this bot's messages. | Stop the other program, or make a new bot for Tidegap. Then press **Check again**. |
| Commands do not work: the listener is not running. | Press **Start listener**. Messages still arrive meanwhile. |
| Commands do not work: the listener cannot reach Telegram. | Check the internet connection, then press **Check again**. |
| Keep this running in a terminal: | Windows has no listener service. Keep `tidegap channels serve` running in a terminal. |

**Disconnect…** removes the paired chat and stops the listener. Tick **Also delete the bot token** to remove the token from the env file too. **Change token…** saves a token for another bot; that removes the paired chat, so connect again after you save it.

From the terminal:

1. Create a bot with [@BotFather](https://t.me/BotFather). Use this bot only for Tidegap. If another program polls the bot, Telegram gives it a `409` error. Pairing then stops.
2. Put the bot token in `~/.config/tidegap/env`. Keep the file at mode `0600`:

   ```
   TIDEGAP_TELEGRAM_BOT_TOKEN=<token>
   ```

   Tidegap ignores a token that you only export in the shell. The listener runs without your shell, so it reads this file only.
3. Run `tidegap channels add telegram`. It prints a 6-digit code. The code is valid for 10 minutes.
4. Send `/pair <code>` to the bot in a private chat. You can also open `https://t.me/<bot>?start=<code>`. Groups are ignored. Five wrong codes stop the pairing.

Pairing installs and starts the listener. On macOS it is the LaunchAgent `com.tidegap.channels`. On Linux it is the systemd user unit `tidegap-channels.service`. Both run `tidegap channels serve` and restart it if it stops. On Windows, keep `tidegap channels serve` running yourself.

### Manage {#telegram-manage}

```bash
tidegap channels list           # paired channels (--json for JSON)
tidegap channels remove <id>    # unpair; the last Telegram channel stops the listener
```

The bot answers only the paired chat. Everyone else gets no reply. If pairing or the listener reports `409`, another program uses the same bot. Create a new bot for Tidegap.

A done message shows the first 600 characters of the result. That text goes to Telegram. A task with `redact_in_receipt` gets no preview. The token never appears in logs or errors.
