// probe_contact.h — the vacuum's answer to a probe poll (rs485/probe_slot.h).
#pragma once
#include <Arduino.h>
#include "vacuum/vacuum.h"      // HAL_VACUUM_SWITCH_PIN, via the board's -I

// The switch is NC to GND against the internal pull-up, so closed reads LOW.
static inline bool probe_contact_closed(void) {
    return !digitalReadFast(HAL_VACUUM_SWITCH_PIN);
}
