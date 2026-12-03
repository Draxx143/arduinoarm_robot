// =====================================================================
//  پیاده‌سازی stub ها برای تست روی host
// =====================================================================
#include "Arduino.h"
#include <deque>

// ---- زمان مجازی ----
uint64_t sim_micros = 0;

unsigned long millis() { return (unsigned long)(sim_micros / 1000ULL); }
unsigned long micros() { return (unsigned long)(sim_micros & 0xFFFFFFFFULL); }

void delay(unsigned long ms) {
    // یک delay واقعی زمان مجازی را جلو می‌برد
    sim_micros += (uint64_t)ms * 1000ULL;
}
void delayMicroseconds(unsigned int us) {
    // عمدی: زمان را جلو نمی‌بریم. این فراخوانی داخل ISR و در بودجه‌ی
    // همان تیک ۵۰ میکروثانیه‌ای انجام می‌شود، پس ساعت را هارنس می‌چرخاند.
    (void)us;
}

// ---- رجیسترهای تایمر ----
volatile uint8_t  TCCR1A = 0, TCCR1B = 0, TIMSK1 = 0, SREG = 0;
volatile uint16_t OCR1A = 0, TCNT1 = 0;
volatile uint8_t  TCCR5A = 0, TCCR5B = 0, TIMSK5 = 0, TIFR5 = 0;
volatile uint16_t OCR5A = 0, OCR5B = 0, TCNT5 = 0;

// ---- پورت‌ها ----
volatile uint8_t g_port_out[SIM_NUM_PORTS] = {0};
volatile uint8_t g_port_in[SIM_NUM_PORTS]  = {0};
volatile uint8_t g_port_ddr[SIM_NUM_PORTS] = {0};

uint8_t digitalPinToPort(uint8_t pin)    { return (uint8_t)(pin >> 3); }
uint8_t digitalPinToBitMask(uint8_t pin) { return (uint8_t)(1u << (pin & 7)); }

volatile uint8_t* portOutputRegister(uint8_t port) {
    return (port < SIM_NUM_PORTS) ? &g_port_out[port] : &g_port_out[0];
}
volatile uint8_t* portInputRegister(uint8_t port) {
    return (port < SIM_NUM_PORTS) ? &g_port_in[port] : &g_port_in[0];
}
volatile uint8_t* portModeRegister(uint8_t port) {
    return (port < SIM_NUM_PORTS) ? &g_port_ddr[port] : &g_port_ddr[0];
}

void pinMode(uint8_t pin, uint8_t mode) {
    uint8_t p = digitalPinToPort(pin), m = digitalPinToBitMask(pin);
    if (mode == OUTPUT) {
        g_port_ddr[p] |= m;
    } else {
        g_port_ddr[p] &= (uint8_t)~m;
        if (mode == INPUT_PULLUP) g_port_in[p] |= m;   // پول‌آپ → HIGH = آزاد
        else                      g_port_in[p] &= (uint8_t)~m;
    }
}

void digitalWrite(uint8_t pin, uint8_t val) {
    uint8_t p = digitalPinToPort(pin), m = digitalPinToBitMask(pin);
    if (val) g_port_out[p] |= m; else g_port_out[p] &= (uint8_t)~m;
}

int digitalRead(uint8_t pin) {
    uint8_t p = digitalPinToPort(pin), m = digitalPinToBitMask(pin);
    return (g_port_in[p] & m) ? HIGH : LOW;
}

int analogRead(uint8_t pin) { (void)pin; return 0; }
void analogWrite(uint8_t pin, int val) { digitalWrite(pin, val ? HIGH : LOW); }

void sim_set_input(uint8_t pin, bool high) {
    uint8_t p = digitalPinToPort(pin), m = digitalPinToBitMask(pin);
    if (high) g_port_in[p] |= m; else g_port_in[p] &= (uint8_t)~m;
}
bool sim_read_output(uint8_t pin) {
    uint8_t p = digitalPinToPort(pin), m = digitalPinToBitMask(pin);
    return (g_port_out[p] & m) != 0;
}
void sim_reset_pins() {
    for (int i = 0; i < SIM_NUM_PORTS; i++) {
        g_port_out[i] = 0; g_port_in[i] = 0; g_port_ddr[i] = 0;
    }
}

// ---- Serial ----
HostSerial Serial;

static std::deque<uint8_t> g_serial_in;

void host_feed_raw(const char* bytes, size_t len) {
    if (!bytes) return;
    for (size_t i = 0; i < len; i++) {
        g_serial_in.push_back((uint8_t)bytes[i]);
    }
}

void host_feed(const char* line) {
    if (line) {
        for (const char* p = line; *p; ++p) g_serial_in.push_back((uint8_t)*p);
    }
    g_serial_in.push_back((uint8_t)'\n');
}

int HostSerial::available() {
    return (int)g_serial_in.size();
}
int HostSerial::read() {
    if (g_serial_in.empty()) return -1;
    uint8_t b = g_serial_in.front();
    g_serial_in.pop_front();
    return (int)b;
}
String HostSerial::readString() {
    std::string s;
    while (!g_serial_in.empty()) {
        s.push_back((char)g_serial_in.front());
        g_serial_in.pop_front();
    }
    return String(s.c_str());
}
String HostSerial::readStringUntil(char term) {
    std::string s;
    while (!g_serial_in.empty()) {
        char c = (char)g_serial_in.front();
        g_serial_in.pop_front();
        if (c == term) break;
        s.push_back(c);
    }
    return String(s.c_str());
}

// ---- EEPROM مجازی ۴ کیلوبایتی ----
namespace {
struct SimEepromInit {
    uint8_t data[SIM_EEPROM_SIZE];
    SimEepromInit() { std::memset(data, 0xFF, sizeof(data)); }
} g_eeprom_init;
}

uint8_t  sim_eeprom[SIM_EEPROM_SIZE];
uint32_t sim_eeprom_writes = 0;
static bool g_sim_eeprom_inited = false;

static void ensure_sim_eeprom() {
    if (!g_sim_eeprom_inited) {
        std::memset(sim_eeprom, 0xFF, sizeof(sim_eeprom));
        g_sim_eeprom_inited = true;
    }
}

uint8_t sim_eeprom_read_byte(uint16_t addr) {
    ensure_sim_eeprom();
    return (addr < SIM_EEPROM_SIZE) ? sim_eeprom[addr] : 0xFF;
}

void sim_eeprom_update_byte(uint16_t addr, uint8_t val) {
    ensure_sim_eeprom();
    if (addr < SIM_EEPROM_SIZE && sim_eeprom[addr] != val) {
        sim_eeprom[addr] = val;
        sim_eeprom_writes++;
    }
}

bool sim_eeprom_is_ready() {
    return true;
}

void sim_eeprom_reset() {
    std::memset(sim_eeprom, 0xFF, sizeof(sim_eeprom));
    g_sim_eeprom_inited = true;
    sim_eeprom_writes = 0;
}
