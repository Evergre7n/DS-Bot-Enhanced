export function mainBotPreemptEnabled(rt) {
  return rt.mainBotPreemptEnabled?.() === true || rt.state?.prefs?.mainBotPreempt === true
}
