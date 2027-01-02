/*
 * Controls that appear on a message row while the pointer rests on it. They become visible and clickable together,
 * 500 ms after the pointer enters, so a quick click on the row opens the message instead of hitting a button that has
 * just appeared under the pointer. Keyboard focus shows them at once. While the row's link is pressed they stay
 * unclickable: a button turning up between press and release would swallow the click.
 */
const REVEAL_DELAY = "group-hover:delay-500 group-[:has(:focus-visible)]:delay-0!";

export const ROW_REVEAL = `pointer-events-none opacity-0 [transition:opacity_100ms,pointer-events_0s_allow-discrete] group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-[:has(>a:active)]:pointer-events-none! ${REVEAL_DELAY}`;

/** The sender picture, which makes room for the checkbox at the same moment. */
export const ROW_CONCEAL = `transition-opacity duration-100 group-hover:opacity-0 group-focus-within:opacity-0 ${REVEAL_DELAY}`;
