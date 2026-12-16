// bedlevel.h — AVR128DB32 bed-leveling module v7 binding (the avr128db32 ×
// bedlevel cell). Board-level bus/LED config is in ../board.h.
//
// From the v7 PCB (MTM/BedLeaveling Module/v7): 16 MHz crystal on PA0/PA1,
// RS485 on USART2 with XDIR on PF3, debug UART on USART1 (J5), I2C on PC2/PC3
// unused.
#pragma once
#include <Arduino.h>

// ─── BLTouch ────────────────────────────────────────────────────────────────
// J4 pin 1: the control line, a 50 Hz servo pulse (Servo lib).
#define HAL_BLTOUCH_SERVO_PIN   PIN_PA4
// J2 pin 1: the trigger output, to GND on J2 pin 2. HIGH = triggered. The
// BLTouch only holds it HIGH for a few ms (non-latching), so the type latches
// it with the pin interrupt below.
#define HAL_BLTOUCH_SENSE_PIN   PIN_PA5
#define HAL_BLTOUCH_SENSE_PORT  PORTA
#define HAL_BLTOUCH_SENSE_bm    PIN5_bm
#define HAL_BLTOUCH_SENSE_CTRL  PORTA.PIN5CTRL
#define HAL_BLTOUCH_SENSE_vect  PORTA_PORT_vect

// ─── Status LEDs ────────────────────────────────────────────────────────────
// Green PD5 is the core's address blink (board.h). Blue PD4: probe triggered.
#define HAL_BEDLEVEL_LED_TRIG   PIN_PD4
