# IF Diary

A memory book for [SillyTavern](https://github.com/SillyTavern/SillyTavern).

The longer a chat gets, the more the AI forgets. IF Diary asks an AI to write your story down as a book, then gives that book to the AI on every turn.

- **Character mode:** the character keeps a first-person diary. Best for chats with one character.
- **Game Master mode:** a chronicle of events plus a profile for each NPC. Best for stories with a large cast.
- **One book per chat:** a book never mixes with your other chats.
- **You approve every page:** read and edit the draft before it is saved, and restore older versions later.

<img src="docs/1-overview.webp" width="640" alt="The Journal tab, with a character's diary and the number of messages recorded, not recorded and hidden">

## Install

In SillyTavern, open **Extensions**, click **Install extension**, paste this link and choose **Install just for me**.

```
https://github.com/Ur-Imaginary-Friend/IF-Diary
```

<img src="docs/2-install.webp" width="640" alt="Where to find Install extension in SillyTavern and where to paste the link">

## Set up

Click the wand next to the message box and choose **IF Diary**. In **Settings**, pick the API Profile that will write the book. If the list is empty, create a Connection Profile under API Connections in SillyTavern.

The interface is in English or Vietnamese.

<img src="docs/3-set-up.webp" width="640" alt="The Settings tab: API Profile, Book size, Use IF Diary in this chat, and Language">

## Write the book

Choose a mode and a message range, click **Select … messages**, then **Write draft**. The book is written in English, whatever language you chat in.

<img src="docs/4-write.webp" width="640" alt="The Write tab: mode, message range and the Select messages button">

## Review and apply

Read the draft, fix anything the AI got wrong, then click **Apply**. The AI reads the book from the next turn on.

With **Hide messages after applying** on, messages already in the book are hidden from the AI to save tokens. They are not deleted, and you can show them again.

<img src="docs/5-review.webp" width="640" alt="A draft with the Apply, Rewrite and Discard draft buttons">

## Read it and keep going

Read or edit the book in **Journal**. When there are new messages, go back to **Write**, select them and write again. **History** keeps older versions.

<img src="docs/6-journal.webp" width="640" alt="The Journal tab, with Delete book and Read full page marked">

## Update

Open **Extensions** and click the circular arrow next to IF Diary. Reload the page after it updates.

## Common problems

| What you see | What to do |
|---|---|
| "The response hit the limit or was cut off" | Raise **Book size** in Settings and write again. |
| The AI returns an error as soon as you write | Your model may not allow 30,000 tokens of output. Try a lower **Book size**, such as 8,000. |
| "… tokens over" | Use a shorter message range and write in several rounds. |
| You want hidden messages back | In Journal, open **Recorded range** and click **Show messages hidden by IF Diary**. |
