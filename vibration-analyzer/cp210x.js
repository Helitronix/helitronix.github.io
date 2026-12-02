// The telemetry radio's USB end (a Silicon Labs CP210x USB-serial chip) over WebUSB, for Chrome on Android.
//
// Android's Chrome has WebUSB but no Web Serial for USB-serial adapters, and Android has no CP210x driver an app or
// page could use, so the page drives the chip itself: a few vendor requests to switch the UART on and set 57,600 baud,
// 8N1, then bulk reads. The object it hands back looks like a Web Serial port (open, readable, writable, close,
// getInfo), so the page's Link uses it unchanged. The requests are Silicon Labs' AN571 ("CP210x Virtual COM Port
// Interface"); the same ones Android serial apps send.
(function (root) {
  'use strict';

  const VID = 0x10c4, PID = 0xea60;          // CP2102/CP2104 and the SiK ground radios built on them
  const REQ_OUT = { requestType: 'vendor', recipient: 'interface' }; // bmRequestType 0x41
  const IFC_ENABLE = 0x00, SET_LINE_CTL = 0x03, SET_MHS = 0x07, SET_BAUDRATE = 0x1e, PURGE = 0x12;
  const LINE_8N1 = 0x0800;                   // 8 data bits (bits 8–15), no parity (4–7), 1 stop bit (0–3)
  const MHS_DTR_RTS_ON = 0x0303;             // DTR and RTS high, with their mask bits
  const PURGE_ALL = 0x000f;                  // both FIFOs, both directions
  const READ_LEN = 512;                      // a multiple of the 64-byte bulk packet

  class Cp210xPort {
    constructor(device) {
      this.device = device;
      this.readable = null;
      this.writable = null;
    }

    getInfo() { return { usbVendorId: this.device.vendorId, usbProductId: this.device.productId }; }

    async open({ baudRate }) {
      const d = this.device;
      await d.open();
      if (d.configuration === null) await d.selectConfiguration(1);
      const intf = d.configuration.interfaces[0];
      this.ifc = intf.interfaceNumber;
      await d.claimInterface(this.ifc);
      const eps = intf.alternate.endpoints;
      const ep = dir => eps.find(e => e.direction === dir && e.type === 'bulk');
      if (!ep('in') || !ep('out')) throw new Error('This USB device has no serial endpoints: is it the radio?');
      this.epIn = ep('in').endpointNumber;
      this.epOut = ep('out').endpointNumber;

      await this.ctrl(IFC_ENABLE, 1);
      const rate = new DataView(new ArrayBuffer(4));
      rate.setUint32(0, baudRate, true);
      await this.ctrl(SET_BAUDRATE, 0, rate.buffer);
      await this.ctrl(SET_LINE_CTL, LINE_8N1);
      await this.ctrl(SET_MHS, MHS_DTR_RTS_ON);
      await this.ctrl(PURGE, PURGE_ALL);

      const port = this;
      this.readable = new ReadableStream({
        async pull(c) {
          // Loops past empty reads so a pull always ends with data, an error, or the stream closed.
          for (;;) {
            let r;
            try { r = await d.transferIn(port.epIn, READ_LEN); }
            catch (e) { if (port.readable) { port.readable = null; c.error(e); } return; } // unplugged or closed
            if (r.status === 'stall') { await d.clearHalt('in', port.epIn); continue; }
            if (r.data && r.data.byteLength) {
              c.enqueue(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength).slice());
              return;
            }
          }
        },
        cancel() { /* close() ends the transfer that's waiting */ },
      });
      this.writable = new WritableStream({
        write: bytes => d.transferOut(port.epOut, bytes),
      });
    }

    ctrl(request, value, data) {
      const setup = { ...REQ_OUT, request, value, index: this.ifc };
      return data ? this.device.controlTransferOut(setup, data) : this.device.controlTransferOut(setup);
    }

    async close() {
      this.readable = this.writable = null;
      const d = this.device;
      if (!d.opened) return;
      try { await this.ctrl(IFC_ENABLE, 0); } catch (e) {}
      try { await d.releaseInterface(this.ifc); } catch (e) {}
      await d.close();
    }
  }

  const Cp210x = {
    VID, PID,
    supported: () => typeof navigator !== 'undefined' && 'usb' in navigator,
    // Chrome asks which device; only CP210x chips are offered.
    request: async () => new Cp210xPort(await navigator.usb.requestDevice({ filters: [{ vendorId: VID, productId: PID }] })),
    // The ones this page was given before, for reconnecting with no picker.
    getPorts: async () => (await navigator.usb.getDevices())
      .filter(d => d.vendorId === VID && d.productId === PID).map(d => new Cp210xPort(d)),
    Port: Cp210xPort,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Cp210x;
  else root.Cp210x = Cp210x;
})(typeof window !== 'undefined' ? window : globalThis);
