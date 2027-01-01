import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const cardSource = readFileSync(join(root, "extensions/plugin-app-email/src/system/components/message-invite-card.tsx"), "utf8");
const dialogSource = readFileSync(join(root, "extensions/plugin-app-calendar/src/pages/(calendar)/calendar/invite-response-dialog.tsx"), "utf8");
const calendarPageSource = readFileSync(join(root, "extensions/plugin-app-calendar/src/pages/(calendar)/calendar/page.tsx"), "utf8");
const deCatalog = JSON.parse(readFileSync(join(root, "public/locales/de.json"), "utf8"));

test("the mail card shows a lasting global toast for unconfirmed answers and sends iCloud answers without undo", () => {
	assert.match(cardSource, /function notifyUnconfirmed\(link: string \| null, gone = false\)/);
	assert.match(cardSource, /toast\(\(\) => \([\s\S]*?invite\.openAppleInvitation[\s\S]*?\), \{ duration: Number\.POSITIVE_INFINITY \}\)/);
	assert.match(cardSource, /if \(!mountedRef\.current\) notifyUnconfirmed\(unconfirmedLink\)/);
	assert.match(cardSource, /if \(unconfirmedRef\.current\) notifyRef\.current\(unconfirmedRef\.current\.link, unconfirmedRef\.current\.gone\)/);
	assert.match(cardSource, /if \(intent\.sendReply && currentInvite\.method === "REQUEST" && isICloudOrganizerAddress\(currentInvite\.organizer\)\) \{[\s\S]*?No undo delay for iCloud[\s\S]*?void fireSend\(\);/);
	assert.match(cardSource, /keepalive: true/);
});

test("an unconfirmed card can retry the selected answer and keeps the notice after reload", () => {
	assert.match(cardSource, /function retryAnswer\(response: InviteResponse\) \{\s*scheduleSend\(\{ response, sendReply: true, note: "", counter: null \}\);/);
	assert.match(cardSource, /onClick=\{\(\) => retryAnswer\(answered\)\}/);
	assert.match(cardSource, /answered && !counterUnconfirmed/);
	assert.match(cardSource, /const \[counterUnconfirmed, setCounterUnconfirmed\] = useState\(initial\?\.icloudCounter === true\)/);
	assert.match(cardSource, /\(icloudUnconfirmed \|\| icloudGone\) && \([\s\S]*?invite\.icloudNotConfirmed[\s\S]*?invite\.icloudNotDelivered[\s\S]*?undo\.retry/);
	assert.match(cardSource, /const \[icloudUnconfirmed, setIcloudUnconfirmed\] = useState\(initial\?\.icloudReply === "unconfirmed"\)/);
	assert.match(cardSource, /setIcloudUnconfirmed\(data\?\.icloudReply === "unconfirmed"\)/);
	assert.match(cardSource, /\.\.\.\(gone \? \{ icloudReply: "gone" as const \} : unconfirmed \? \{ icloudReply: "unconfirmed" as const \} : \{\}\)/);
	assert.match(cardSource, /\.\.\.\(unconfirmedLink \? \{ appleLink: unconfirmedLink \} : \{\}\)/);
});

test("the calendar dialog shows the calm notice and Apple link instead of success when unconfirmed", () => {
	const checkIndex = dialogSource.indexOf('data.icloudReply === "unconfirmed"');
	const successIndex = dialogSource.indexOf("toast.success");
	assert.ok(checkIndex >= 0 && successIndex >= 0);
	assert.ok(checkIndex < successIndex, "the unconfirmed check must run before any success toast");
	assert.match(dialogSource, /if \(unconfirmedReply\) \{\s*setUnconfirmed\(\{ answer, link \}\);[\s\S]*?return;\s*\}/);
	assert.match(dialogSource, /startsWith\("https:\/\/www\.icloud\.com\/calendar\/event\/#"\)/);
	assert.match(dialogSource, /invite\.icloudNotConfirmed[\s\S]*?invite\.icloudNotDelivered[\s\S]*?invite\.openAppleInvitation[\s\S]*?undo\.retry/);
	assert.match(dialogSource, /onOpenChange=\{\(open\) => \{ if \(!open && pending === null\)/);
	assert.match(dialogSource, /const goneReply = data\.icloudReply === "gone"/);
	assert.match(dialogSource, /if \(goneReply\) \{\s*setUnconfirmed\(\{ answer, link: null, gone: true \}\);/);
	assert.match(dialogSource, /unconfirmed\.gone \? t\("invite\.icloudEventGone"\)/);
	assert.match(dialogSource, /unconfirmed\.gone \? \([\s\S]*?respond\("declined"\)[\s\S]*?invite\.removeFromCalendar/);
});

test("a gone iCloud event says so calmly, offers Remove from calendar, and has no Apple link or retry", () => {
	assert.match(cardSource, /const gone = data\.icloudReply === "gone"/);
	assert.match(cardSource, /const \[icloudGone, setIcloudGone\] = useState\(initial\?\.icloudReply === "gone"\)/);
	assert.match(cardSource, /\.\.\.\(gone \? \{ icloudReply: "gone" as const \}/);
	assert.match(cardSource, /icloudGone \? t\("invite\.icloudEventGone"\)/);
	assert.match(cardSource, /icloudGone \? \([\s\S]*?scheduleSend\(\{ response: "declined"[\s\S]*?invite\.removeFromCalendar/);
	assert.match(cardSource, /!icloudGone && appleLink &&/);
	assert.match(cardSource, /!icloudGone && eventId && answered !== "declined"/);
	assert.equal(deCatalog["invite.icloudEventGone"], "Der Organisator hat diesen Termin bei iCloud gelöscht.");
});

test("the card shows the organizer CN or iCloud and German roles and choices are capitalized", () => {
	assert.match(cardSource, /function inviteOrganizerDisplay\(invite: Pick<InviteView, "organizer" \| "organizerName"> \| null\): string/);
	assert.match(cardSource, /return invite\?\.organizerName\?\.trim\(\) \|\| "iCloud";/);
	assert.match(cardSource, /\.\.\.\(currentInvite\.organizer \? \[\{ email: organizerDisplay, role: t\("invite\.organizerRole"\) \}\] : \[\]\)/);
	assert.match(cardSource, /organizerDisplay \? ` → \$\{organizerDisplay\}`/);
	assert.match(cardSource, /locale !== "de" && "lowercase"/);
	assert.equal(deCatalog["invite.organizerRole"], "Organisator");
	assert.equal(deCatalog["invite.needsConfirmation"], "Antwort ausstehend");
	assert.equal(deCatalog["invite.choice.yes"], "Ja");
	assert.equal(deCatalog["invite.choice.no"], "Nein");
});

test("calendar views and dialogs never show an iCloud organizer address", () => {
	assert.match(calendarPageSource, /displayStoredAttendees\(event\.attendees\)\.join\(", "\)/);
	assert.match(calendarPageSource, /displayStoredAttendee\(email\)/);
	assert.match(calendarPageSource, /displayStoredAttendee\(item\.guest\)/);
	assert.match(calendarPageSource, /attendees: storedAttendeesForSave\(guests, editing\?\.attendees\)/);
});
