// Renders guided settings panels from panel definitions. The panel is a view over the
// same state as the settings list: it reads effective values through the host and
// writes through the host, which routes into the list inputs, so validation, the
// pending draft and "Review and apply" are shared. No global names are leaked; the
// API is exported on window.PanelRenderer.
(function () {
  'use strict';

  const engine = window.PanelEngine;
  let mounted = null; // { container, definitions, host, updaters: [], fieldElements: Map }

  // Experiment (2026-10-20): a field's help text hides behind an "i" button in its head and
  // opens on tap, so the panels read as labels and controls only. Set to false to show the
  // help text under every field again, as before.
  const COLLAPSIBLE_HELP = true;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function slug(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  }

  function isFocused(node) {
    return node && document.activeElement === node;
  }

  // Typing passes through empty and partial states: "" after a backspace, "5." on a
  // number input (the browser reports "" for that), "-" on a coordinate. Committing those
  // as 0 flips on/off switches and gate conditions, which disables the field under the
  // person's finger. Such entries are ignored; null means "nothing to commit yet".
  function entryNumber(input) {
    const text = String(input.value || '').trim();
    if (text === '') return null;
    const number = Number(text.replace(',', '.'));
    return Number.isFinite(number) ? number : null;
  }

  // While a field has focus its display is left alone, so after focus leaves it is
  // brought back in line with the draft (a cleared or clamped entry shows the value
  // that will actually be written). Deferred so a focus move to a sibling control,
  // such as the unit select of a duration, is seen by the update.
  function resyncOnBlur(input, control, field, host) {
    input.addEventListener('blur', () => {
      setTimeout(() => control.update(host.getValue(field.key)), 0);
    });
  }

  function fieldLabel(field, host) {
    if (field.label) return field.label;
    const key = engine.fieldKeys(field)[0];
    return key ? host.getLabel(key) : '';
  }

  function fieldHelp(field, host) {
    if (field.help !== undefined) return field.help;
    if (field.control === 'mode' || field.control === 'choice' || field.control === 'switch') return '';
    const key = engine.fieldKeys(field)[0];
    return key ? host.getDescription(key) : '';
  }

  function gateReason(condition, host, explicit) {
    if (explicit) return explicit;
    const keys = Array.from(engine.conditionKeys(condition));
    if (!keys.length) return 'Not available with the current settings.';
    const labels = keys.map(key => {
      const setting = host.getSetting(key);
      return setting ? host.getLabel(key) : key;
    });
    return `Only used with: ${labels.join(', ')}.`;
  }

  // ---- controls -------------------------------------------------------------------

  // Optional on/off switch in front of a numeric control where 0 means off. Off writes 0
  // and remembers the value; on restores it, or uses the field's onDefault.
  function attachOffToggle(field, host, wrap, inputsNode, fallback) {
    if (!field.zeroMeansOff) return null;
    let remembered = null;
    const toggle = makeToggleSwitch(on => {
      if (on) {
        const value = engine.toNumber(remembered) > 0 ? remembered : fallback();
        host.setValue(field.key, String(value));
        (field.onAlso || []).forEach(item => {
          if (engine.evaluateCondition(item.when, host.getValue)) host.setValue(item.key, String(item.value));
        });
      } else {
        const current = host.getValue(field.key);
        if (engine.toNumber(current) > 0) remembered = current;
        host.setValue(field.key, '0');
      }
    });
    wrap.insertBefore(toggle.label, wrap.firstChild);
    return {
      input: toggle.input,
      update(raw, value) {
        const on = raw > 0;
        toggle.input.checked = on;
        toggle.text.textContent = on ? 'On' : (field.offLabel || 'Off');
        if (on) remembered = value;
        inputsNode.classList.toggle('hidden', !on);
        return on;
      },
    };
  }

  function makeNumberControl(field, setting, host) {
    const input = el('input', 'panel-input');
    input.type = 'number';
    input.step = setting.conversion === 'float' ? '0.01' : '1';
    if (setting.min !== undefined) input.min = field.zeroMeansOff ? Math.max(1, Number(setting.min) || 1) : setting.min;
    if (setting.max !== undefined) input.max = setting.max;
    input.addEventListener('input', () => {
      const number = entryNumber(input);
      if (number === null) return;
      if (field.zeroMeansOff && number <= 0) return; // off is the toggle's job
      host.setValue(field.key, input.value.trim());
    });
    const wrap = el('div', 'panel-control panel-control-number');
    const inputs = el('span', 'panel-duration-inputs');
    inputs.appendChild(input);
    if (field.unit) inputs.appendChild(el('span', 'panel-unit', field.unit));
    wrap.appendChild(inputs);
    const toggle = attachOffToggle(field, host, wrap, inputs, () => (field.onDefault !== undefined ? field.onDefault : 1));
    let externallyDisabled = false;
    let off = false;
    const applyDisabled = () => {
      input.disabled = externallyDisabled || off;
      if (toggle) toggle.input.disabled = externallyDisabled;
    };
    const control = {
      node: wrap,
      focusable: toggle ? toggle.input : input,
      update(value) {
        if (toggle) off = !toggle.update(engine.toNumber(value), value);
        if (!isFocused(input)) input.value = value ?? '';
        applyDisabled();
      },
      setDisabled(disabled) { externallyDisabled = disabled; applyDisabled(); },
    };
    resyncOnBlur(input, control, field, host);
    return control;
  }

  const DURATION_UNITS = {
    s: [{ value: 1, label: 'seconds' }, { value: 60, label: 'minutes' }, { value: 3600, label: 'hours' }, { value: 86400, label: 'days' }],
    h: [{ value: 1, label: 'hours' }, { value: 24, label: 'days' }],
  };

  function guessUnit(units, raw) {
    const value = engine.toNumber(raw);
    if (!Number.isFinite(value) || value <= 0) return units[0].value;
    for (let i = units.length - 1; i >= 0; i -= 1) {
      if (value % units[i].value === 0) return units[i].value;
    }
    return units[0].value;
  }

  function makeToggleSwitch(onChange) {
    const label = el('label', 'panel-toggle');
    const input = el('input');
    input.type = 'checkbox';
    input.addEventListener('change', () => onChange(input.checked));
    const knob = el('span', 'panel-toggle-knob');
    const text = el('span', 'panel-toggle-text', '');
    label.appendChild(input);
    label.appendChild(knob);
    label.appendChild(text);
    return { label, input, text };
  }

  function makeDurationControl(field, setting, host) {
    const units = DURATION_UNITS[field.unit] || DURATION_UNITS.s;
    const input = el('input', 'panel-input');
    input.type = 'number';
    input.min = field.zeroMeansOff ? '1' : '0';
    input.step = '1';
    const select = el('select', 'panel-select');
    units.forEach(unit => {
      const option = el('option', null, unit.label);
      option.value = String(unit.value);
      select.appendChild(option);
    });
    let unitValue = units[0].value;
    let remembered = null;
    let externallyDisabled = false;
    const commit = () => {
      const number = entryNumber(input);
      if (number === null) return;
      const count = Math.max(0, number);
      if (field.zeroMeansOff && count <= 0) return; // off is the toggle's job
      host.setValue(field.key, String(Math.round(count * unitValue)));
    };
    input.addEventListener('input', commit);
    select.addEventListener('change', () => {
      unitValue = Number(select.value);
      commit();
    });
    const wrap = el('div', 'panel-control panel-control-duration');
    let toggle = null;
    if (field.zeroMeansOff) {
      // Off writes 0 and remembers the value; on restores it or uses the field's default.
      toggle = makeToggleSwitch(on => {
        if (on) {
          const fallback = field.onDefault !== undefined ? field.onDefault : (field.unit === 'h' ? 24 : 300);
          const value = engine.toNumber(remembered) > 0 ? remembered : fallback;
          host.setValue(field.key, String(value));
        } else {
          const current = host.getValue(field.key);
          if (engine.toNumber(current) > 0) remembered = current;
          host.setValue(field.key, '0');
        }
      });
      wrap.appendChild(toggle.label);
    }
    const inputs = el('span', 'panel-duration-inputs');
    inputs.appendChild(input);
    inputs.appendChild(select);
    wrap.appendChild(inputs);
    const applyDisabled = () => {
      const off = toggle ? !toggle.input.checked : false;
      input.disabled = externallyDisabled || off;
      select.disabled = externallyDisabled || off;
      inputs.classList.toggle('hidden', off);
      if (toggle) toggle.input.disabled = externallyDisabled;
    };
    const control = {
      node: wrap,
      focusable: toggle ? toggle.input : input,
      update(value) {
        const raw = engine.toNumber(value);
        if (toggle) {
          const on = raw > 0;
          toggle.input.checked = on;
          toggle.text.textContent = on ? 'On' : (field.offLabel || 'Off');
          if (on) remembered = value;
        }
        if (!isFocused(input) && !isFocused(select)) {
          unitValue = guessUnit(units, raw);
          select.value = String(unitValue);
          input.value = Number.isFinite(raw) ? String(raw / unitValue) : '';
        }
        applyDisabled();
      },
      setDisabled(disabled) { externallyDisabled = disabled; applyDisabled(); },
    };
    resyncOnBlur(input, control, field, host);
    resyncOnBlur(select, control, field, host);
    return control;
  }

  function makeSwitchControl(field, host) {
    let remembered = null;
    const toggle = makeToggleSwitch(on => {
      if (!on) {
        remembered = {};
        Object.keys(field.turnOff || {}).forEach(key => { remembered[key] = host.getValue(key); });
      }
      engine.switchWrites(field, on, host.getValue, remembered).forEach(write => host.setValue(write.key, String(write.value)));
    });
    return {
      node: toggle.label,
      focusable: toggle.input,
      update() {
        const on = engine.isSwitchOn(field, host.getValue);
        toggle.input.checked = on;
        toggle.text.textContent = on ? 'On' : 'Off';
      },
      setDisabled(disabled) { toggle.input.disabled = disabled; },
    };
  }

  function makeUtcHourControl(field, setting, host) {
    const input = el('input', 'panel-input panel-input-hour');
    input.type = 'number';
    input.min = '0';
    input.max = '23';
    input.step = '1';
    input.addEventListener('input', () => {
      const number = entryNumber(input);
      if (number === null) return;
      const hour = Math.max(0, Math.min(23, Math.trunc(number)));
      host.setValue(field.key, String(hour));
    });
    const local = el('span', 'panel-hint', '');
    const wrap = el('div', 'panel-control panel-control-hour');
    wrap.appendChild(input);
    wrap.appendChild(el('span', 'panel-unit', 'h UTC'));
    wrap.appendChild(local);
    const control = {
      node: wrap,
      focusable: input,
      update(value) {
        if (!isFocused(input)) input.value = value ?? '';
        const localTime = host.formatLocalTime ? host.formatLocalTime(value) : null;
        local.textContent = localTime ? `= ${localTime} local` : '';
      },
      setDisabled(disabled) { input.disabled = disabled; },
    };
    resyncOnBlur(input, control, field, host);
    return control;
  }

  function makeToggleControl(field, setting, host) {
    const toggle = makeToggleSwitch(on => host.setValue(field.key, on ? 'true' : 'false'));
    return {
      node: toggle.label,
      focusable: toggle.input,
      update(value) {
        const on = engine.toBool(value);
        toggle.input.checked = on;
        toggle.text.textContent = on ? 'On' : 'Off';
      },
      setDisabled(disabled) { toggle.input.disabled = disabled; },
    };
  }

  function makeCoordinateControl(field, setting, host) {
    const input = el('input', 'panel-input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.placeholder = 'decimal degrees';
    input.addEventListener('input', () => {
      const degrees = entryNumber(input);
      if (degrees !== null) host.setValue(field.key, String(Math.round(degrees * 1e7)));
    });
    const wrap = el('div', 'panel-control');
    wrap.appendChild(input);
    wrap.appendChild(el('span', 'panel-unit', 'degrees'));
    const control = {
      node: wrap,
      focusable: input,
      update(value) {
        if (isFocused(input)) return;
        const raw = engine.toNumber(value);
        input.value = Number.isFinite(raw) ? (raw / 1e7).toFixed(7) : '';
      },
      setDisabled(disabled) { input.disabled = disabled; },
    };
    resyncOnBlur(input, control, field, host);
    return control;
  }

  function makeTextControl(field, setting, host) {
    const input = el('input', 'panel-input panel-input-mono');
    input.type = 'text';
    input.addEventListener('input', () => host.setValue(field.key, input.value.trim()));
    const wrap = el('div', 'panel-control');
    wrap.appendChild(input);
    return {
      node: wrap,
      focusable: input,
      update(value) { if (!isFocused(input)) input.value = value ?? ''; },
      setDisabled(disabled) { input.disabled = disabled; },
    };
  }

  function makeTextControl2(field, setting, host) {
    const input = el('input', 'panel-input');
    input.type = 'text';
    if (setting && setting.conversion === 'string' && Number.isFinite(setting.length)) input.maxLength = setting.length;
    input.addEventListener('input', () => host.setValue(field.key, input.value));
    const wrap = el('div', 'panel-control');
    wrap.appendChild(input);
    return {
      node: wrap,
      focusable: input,
      update(value) { if (!isFocused(input)) input.value = value ?? ''; },
      setDisabled(disabled) { input.disabled = disabled; },
    };
  }

  function makePinControl(field, setting, host) {
    const input = el('input', 'panel-input panel-input-pin');
    input.type = 'text';
    input.inputMode = 'numeric';
    input.maxLength = 4;
    input.placeholder = '0000';
    input.addEventListener('input', () => {
      const digits = input.value.replace(/\D/g, '').slice(0, 4);
      if (input.value !== digits) input.value = digits;
      if (digits.length === 4 && host.pinFromDigits) host.setValue(field.key, host.pinFromDigits(digits));
    });
    const wrap = el('div', 'panel-control');
    wrap.appendChild(input);
    const hint = el('span', 'panel-hint', '');
    wrap.appendChild(hint);
    return {
      node: wrap,
      focusable: input,
      update(value) {
        const digits = host.pinDigits ? host.pinDigits(value) : '';
        if (!isFocused(input)) input.value = digits;
        hint.textContent = digits && digits !== '0000' ? 'PIN required' : 'No PIN';
      },
      setDisabled(disabled) { input.disabled = disabled; },
    };
  }

  function makeSelectControl(field, setting, host) {
    const select = el('select', 'panel-select panel-select-wide');
    const options = host.getOptions ? host.getOptions(field.key) || [] : [];
    options.forEach(option => {
      const node = el('option', null, option.label);
      node.value = String(option.value);
      select.appendChild(node);
    });
    select.addEventListener('change', () => host.setValue(field.key, select.value));
    const wrap = el('div', 'panel-control');
    wrap.appendChild(select);
    const unknown = el('span', 'panel-hint', '');
    wrap.appendChild(unknown);
    return {
      node: wrap,
      focusable: select,
      update(value) {
        const text = String(value ?? '');
        const known = options.some(option => String(option.value) === text);
        if (!isFocused(select)) select.value = known ? text : '';
        unknown.textContent = known || text === '' ? '' : `Device value ${text} is not in the list.`;
      },
      setDisabled(disabled) { select.disabled = disabled; },
    };
  }

  // Data rate picker whose options follow the region (field.regionKey): DR numbers shown
  // with their spreading factor and bandwidth, rebuilt whenever the region changes.
  function makeDataRateControl(field, setting, host) {
    const select = el('select', 'panel-select panel-select-wide');
    const maxDr = Number.isFinite(Number(setting.max)) ? Number(setting.max) : 15;
    let builtFor = null;
    let builtWithUnknown = null;
    const rebuild = (region, current) => {
      const options = engine.dataRateOptions(region, maxDr);
      const known = options.some(option => String(option.value) === current);
      const unknown = current !== '' && !known ? current : null;
      if (builtFor === String(region) && builtWithUnknown === unknown && select.options.length) return;
      select.innerHTML = '';
      options.forEach(option => {
        const node = el('option', null, option.label);
        node.value = String(option.value);
        select.appendChild(node);
      });
      if (unknown !== null) {
        const node = el('option', null, `DR${unknown} (not defined for this region)`);
        node.value = unknown;
        select.appendChild(node);
      }
      if (!options.length && unknown === null) {
        const node = el('option', null, 'Select a region first');
        node.value = '';
        select.appendChild(node);
      }
      builtFor = String(region);
      builtWithUnknown = unknown;
    };
    select.addEventListener('change', () => { if (select.value !== '') host.setValue(field.key, select.value); });
    const wrap = el('div', 'panel-control');
    wrap.appendChild(select);
    const hint = el('span', 'panel-hint', '');
    wrap.appendChild(hint);
    return {
      node: wrap,
      focusable: select,
      update(value) {
        const text = String(value ?? '');
        const region = host.getValue(field.regionKey);
        rebuild(region, text);
        if (!isFocused(select)) select.value = text;
        const described = engine.describeDataRate(region, text);
        hint.textContent = text === '' || described ? '' : `DR${text} is not defined for this region (LoRaWAN Regional Parameters).`;
      },
      setDisabled(disabled) { select.disabled = disabled; },
    };
  }

  function makeHexControl(field, setting, host) {
    const input = el('input', 'panel-input panel-input-mono');
    input.type = field.secret ? 'password' : 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    const bytes = setting && Number.isFinite(setting.length) ? setting.length : null;
    if (bytes) input.placeholder = `${bytes} bytes, ${bytes * 2} hex characters`;
    input.addEventListener('input', () => host.setValue(field.key, input.value.replace(/[^0-9a-fA-F]/g, '').toUpperCase()));
    const wrap = el('div', 'panel-control');
    wrap.appendChild(input);
    let reveal = null;
    if (field.secret) {
      reveal = el('button', 'panel-inline-button', 'Show');
      reveal.type = 'button';
      reveal.addEventListener('click', () => {
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        reveal.textContent = showing ? 'Show' : 'Hide';
      });
      wrap.appendChild(reveal);
    }
    let generate = null;
    if (field.generate && bytes) {
      // Fills the field with random bytes (a cluster key, for example) and shows them, so the
      // person can copy the key to the other devices before it is applied.
      generate = el('button', 'panel-inline-button panel-generate', 'Generate');
      generate.type = 'button';
      generate.title = `Fill with ${bytes} random bytes`;
      generate.addEventListener('click', () => {
        const random = new Uint8Array(bytes);
        (window.crypto || {}).getRandomValues ? window.crypto.getRandomValues(random) : random.forEach((_, i) => { random[i] = Math.floor(Math.random() * 256); });
        const hex = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
        host.setValue(field.key, hex);
        input.value = hex;
        if (reveal) { input.type = 'text'; reveal.textContent = 'Hide'; }
      });
      wrap.appendChild(generate);
    }
    if (field.copy) {
      // Copies the current value (a key to carry to the other devices) to the clipboard.
      const copy = el('button', 'panel-inline-button panel-copy');
      copy.type = 'button';
      copy.title = `Copy the ${fieldLabel(field, host).toLowerCase()}`;
      copy.setAttribute('aria-label', copy.title);
      const icon = el('span', 'icon copy');
      icon.setAttribute('aria-hidden', 'true');
      copy.appendChild(icon);
      copy.addEventListener('click', () => {
        const text = input.value || '';
        const done = () => { if (host.notify) host.notify(`${fieldLabel(field, host)} copied to the clipboard.`); };
        const failed = () => { if (host.notify) host.notify('Could not copy to the clipboard.'); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, failed);
        } else {
          failed();
        }
      });
      wrap.appendChild(copy);
    }
    const control = {
      node: wrap,
      focusable: input,
      update(value) { if (!isFocused(input)) input.value = value ?? ''; },
      setDisabled(disabled) { input.disabled = disabled; if (generate) generate.disabled = disabled; },
    };
    resyncOnBlur(input, control, field, host);
    return control;
  }

  // One byte of a byte-array setting (field.byte), as a select when the field lists options
  // and as a number otherwise. Writes the whole array back through the host so the list
  // input, validation and the draft stay the single source of truth.
  function makeByteControl(field, setting, host) {
    const length = setting && Number.isFinite(setting.length) ? setting.length : field.byte + 1;
    const index = field.byte;
    const write = byte => host.setValue(field.key, engine.setByte(host.getValue(field.key), index, byte, length));
    const wrap = el('div', 'panel-control');
    if (Array.isArray(field.options)) {
      const select = el('select', 'panel-select panel-select-wide');
      field.options.forEach(option => {
        const node = el('option', null, option.label);
        node.value = String(option.value);
        select.appendChild(node);
      });
      select.addEventListener('change', () => { if (select.value !== '') write(Number(select.value)); });
      wrap.appendChild(select);
      const unknown = el('span', 'panel-hint', '');
      wrap.appendChild(unknown);
      return {
        node: wrap,
        focusable: select,
        update(value) {
          const byte = engine.byteAt(value, index);
          const text = Number.isFinite(byte) ? String(byte) : '';
          const known = field.options.some(option => String(option.value) === text);
          if (!isFocused(select)) select.value = known ? text : '';
          unknown.textContent = known || text === '' ? '' : `Device value ${text} is not in the list.`;
        },
        setDisabled(disabled) { select.disabled = disabled; },
      };
    }
    const input = el('input', 'panel-input');
    input.type = 'number';
    input.step = '1';
    input.min = Number.isFinite(field.min) ? field.min : 0;
    input.max = Number.isFinite(field.max) ? field.max : 255;
    input.addEventListener('input', () => {
      const number = entryNumber(input);
      if (number === null) return; // empty or partial: nothing to commit yet
      write(number);
    });
    const inputs = el('span', 'panel-duration-inputs');
    inputs.appendChild(input);
    if (field.unit) inputs.appendChild(el('span', 'panel-unit', field.unit));
    wrap.appendChild(inputs);
    const control = {
      node: wrap,
      focusable: input,
      update(value) {
        if (isFocused(input)) return;
        const byte = engine.byteAt(value, index);
        input.value = Number.isFinite(byte) ? String(byte) : '';
      },
      setDisabled(disabled) { input.disabled = disabled; },
    };
    resyncOnBlur(input, control, field, host);
    return control;
  }

  function makeMacControl(field, setting, host) {
    const input = el('input', 'panel-input panel-input-mono');
    input.type = 'text';
    input.placeholder = 'AA:BB:CC:DD:EE:FF';
    input.spellcheck = false;
    input.addEventListener('input', () => {
      const hex = host.macFromInput ? host.macFromInput(input.value) : input.value.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
      if (hex.length === 12) host.setValue(field.key, hex);
    });
    const wrap = el('div', 'panel-control');
    wrap.appendChild(input);
    return {
      node: wrap,
      focusable: input,
      update(value) { if (!isFocused(input)) input.value = host.macDisplay ? host.macDisplay(value) : (value ?? ''); },
      setDisabled(disabled) { input.disabled = disabled; },
    };
  }

  function makeHexNumberControl(field, setting, host) {
    const input = el('input', 'panel-input panel-input-mono');
    input.type = 'text';
    input.placeholder = '0x0000';
    input.spellcheck = false;
    input.addEventListener('input', () => {
      const clean = input.value.trim().replace(/^0x/i, '');
      if (/^[0-9a-fA-F]{1,4}$/.test(clean)) host.setValue(field.key, String(parseInt(clean, 16)));
    });
    const wrap = el('div', 'panel-control');
    wrap.appendChild(input);
    const decimal = el('span', 'panel-hint', '');
    wrap.appendChild(decimal);
    return {
      node: wrap,
      focusable: input,
      update(value) {
        const number = engine.toNumber(value);
        if (!isFocused(input)) input.value = Number.isFinite(number) ? `0x${number.toString(16).toUpperCase().padStart(4, '0')}` : '';
        decimal.textContent = Number.isFinite(number) ? `= ${number}` : '';
      },
      setDisabled(disabled) { input.disabled = disabled; },
    };
  }

  function portRows(host) {
    return host.getPorts ? host.getPorts() : [];
  }

  // Name plus a muted "port N" tag, so a message type is recognisable by its port too.
  function portLabel(port) {
    const node = el('span', 'panel-port-label');
    node.appendChild(el('span', null, port.label));
    node.appendChild(document.createTextNode(' ')); // keeps the words apart in copied or spoken text
    node.appendChild(el('span', 'port-number', `port ${port.number}`));
    return node;
  }

  function makePortsControl(field, setting, host) {
    const wrap = el('div', 'panel-ports');
    const boxes = [];
    portRows(host).forEach(port => {
      const label = el('label', 'panel-port');
      const input = el('input');
      input.type = 'checkbox';
      input.addEventListener('change', () => {
        const mask = engine.setPort(host.getValue(field.key), port.number, input.checked);
        host.setValue(field.key, String(mask));
      });
      label.appendChild(input);
      label.appendChild(portLabel(port));
      wrap.appendChild(label);
      boxes.push({ input, port });
    });
    return {
      node: wrap,
      focusable: boxes[0] ? boxes[0].input : null,
      update(value) {
        boxes.forEach(({ input, port }) => { input.checked = engine.isPortSet(value, port.number); });
      },
      setDisabled(disabled) { boxes.forEach(({ input }) => { input.disabled = disabled; }); },
    };
  }

  function makeMatrixControl(field, host, columns) {
    const table = el('table', 'panel-matrix');
    const head = el('thead');
    const headRow = el('tr');
    headRow.appendChild(el('th', 'panel-matrix-name', 'Message type'));
    columns.forEach(column => headRow.appendChild(el('th', null, column.label)));
    head.appendChild(headRow);
    table.appendChild(head);
    const body = el('tbody');
    const cells = [];
    portRows(host).forEach(port => {
      const row = el('tr');
      const name = el('td', 'panel-matrix-name');
      name.appendChild(portLabel(port));
      row.appendChild(name);
      columns.forEach(column => {
        const cell = el('td');
        const input = el('input');
        input.type = 'checkbox';
        input.setAttribute('aria-label', `${port.label} (port ${port.number}) ${column.label}`);
        input.addEventListener('change', () => {
          const mask = engine.setPort(host.getValue(column.key), port.number, input.checked);
          host.setValue(column.key, String(mask));
        });
        cell.appendChild(input);
        row.appendChild(cell);
        cells.push({ input, port, column });
      });
      body.appendChild(row);
    });
    table.appendChild(body);
    const wrap = el('div', 'panel-matrix-wrap');
    wrap.appendChild(table);
    return {
      node: wrap,
      focusable: cells[0] ? cells[0].input : null,
      update() {
        cells.forEach(({ input, port, column }) => { input.checked = engine.isPortSet(host.getValue(column.key), port.number); });
      },
      setDisabled(disabled) { cells.forEach(({ input }) => { input.disabled = disabled; }); },
    };
  }

  function makeOptionsControl(field, host, name) {
    const wrap = el('div', 'panel-options');
    const inputs = [];
    (field.options || []).forEach(option => {
      const label = el('label', 'panel-option');
      const input = el('input');
      input.type = 'radio';
      input.name = name;
      input.value = option.id;
      input.addEventListener('change', () => {
        if (!input.checked) return;
        engine.optionWrites(option, host.getValue).forEach(write => host.setValue(write.key, String(write.value)));
      });
      const body = el('span', 'panel-option-body');
      body.appendChild(el('span', 'panel-option-title', option.label));
      if (option.help) body.appendChild(el('span', 'panel-option-help', option.help));
      label.appendChild(input);
      label.appendChild(body);
      wrap.appendChild(label);
      inputs.push({ input, option, label });
    });
    return {
      node: wrap,
      focusable: inputs[0] ? inputs[0].input : null,
      update() {
        const current = engine.resolveOption(field, host.getValue);
        inputs.forEach(({ input, option, label }) => {
          input.checked = Boolean(current && current.id === option.id);
          label.classList.toggle('selected', input.checked);
        });
      },
      setDisabled(disabled) { inputs.forEach(({ input }) => { input.disabled = disabled; }); },
    };
  }

  function makeControl(field, setting, host, name) {
    switch (field.control) {
      case 'mode':
      case 'choice':
        return makeOptionsControl(field, host, name);
      case 'switch':
        return makeSwitchControl(field, host);
      case 'text':
        return makeTextControl2(field, setting, host);
      case 'pin':
        return makePinControl(field, setting, host);
      case 'select':
        return makeSelectControl(field, setting, host);
      case 'datarate':
        return makeDataRateControl(field, setting, host);
      case 'hex':
        return makeHexControl(field, setting, host);
      case 'byte':
        return makeByteControl(field, setting, host);
      case 'ports':
        return makePortsControl(field, setting, host);
      case 'matrix':
        return makeMatrixControl(field, host, field.__columns || []);
      case 'mac':
        return makeMacControl(field, setting, host);
      case 'hex-number':
        return makeHexNumberControl(field, setting, host);
      case 'duration':
        return makeDurationControl(field, setting, host);
      case 'utc-hour':
        return makeUtcHourControl(field, setting, host);
      case 'toggle':
        return makeToggleControl(field, setting, host);
      case 'coordinate':
        return makeCoordinateControl(field, setting, host);
      case 'bytes':
        return makeTextControl(field, setting, host);
      default:
        if (setting && setting.conversion === 'bool') return makeToggleControl(field, setting, host);
        if (setting && ['uint32', 'uint16', 'uint8', 'int32', 'int8', 'float'].includes(setting.conversion)) {
          return makeNumberControl(field, setting, host);
        }
        return makeTextControl(field, setting, host);
    }
  }

  // ---- fields -----------------------------------------------------------------------

  // A read-only line the host fills in (host.getStatus(id) -> { text, tone } or null), such as
  // what the device reports about its hardware. Hidden while the host has nothing to say, and
  // always on hosts without getStatus (the composer, which has no device).
  function renderStatusField(field, host, state) {
    const row = el('div', 'panel-field panel-field-status hidden');
    row.dataset.status = field.status;
    const head = el('div', 'panel-field-head');
    head.appendChild(el('span', 'panel-field-label', field.label || ''));
    row.appendChild(head);
    const text = el('div', 'panel-status-text', '');
    row.appendChild(text);
    state.updaters.push(() => {
      const status = host.getStatus ? host.getStatus(field.status) : null;
      row.classList.toggle('hidden', !status);
      if (!status) return;
      text.textContent = status.text || '';
      text.dataset.tone = status.tone || 'neutral';
    });
    return row;
  }

  // A field's help text under the row; with COLLAPSIBLE_HELP behind an "i" button in its head
  // (inserted before `beforeNode`, or at the end of the head).
  function attachHelp(row, head, beforeNode, help, labelText) {
    if (!help) return;
    const helpNode = el('div', 'panel-field-help', help);
    if (COLLAPSIBLE_HELP) {
      helpNode.classList.add('panel-field-help-collapsible');
      helpNode.hidden = true;
      const info = el('button', 'panel-info-button', 'i');
      info.type = 'button';
      info.title = 'Show explanation';
      info.setAttribute('aria-label', `Explain ${labelText}`);
      info.setAttribute('aria-expanded', 'false');
      info.addEventListener('click', () => {
        const open = helpNode.hidden;
        helpNode.hidden = !open;
        info.setAttribute('aria-expanded', String(open));
        info.classList.toggle('is-open', open);
        info.title = open ? 'Hide explanation' : 'Show explanation';
      });
      head.insertBefore(info, beforeNode || null);
    }
    row.appendChild(helpNode);
  }

  // ---- VHF beacon preview -------------------------------------------------------------
  // Draws one burst of the VHF beacon as a Morse-like strip (pulse length, spacing, count) from
  // the effective values, and plays it with a moving playhead, a flashing lamp and the sound a
  // tracking receiver makes: a tone while the carrier is on, over faint receiver hiss. The
  // timing is the firmware's (engine.vhfBeaconPattern); the pitch is the receiver's choice, so a
  // fixed 1 kHz tone stands in for it. Bursts are repeated at the real interval while it is 10 s
  // or shorter; a longer interval plays one burst and says when the next one would come.
  const VHF_TONE_HZ = 1000;
  const VHF_MAX_PLAY_MS = 30000;
  const VHF_REPEAT_LIMIT_MS = 10000;
  let activeVhfPlayer = null;

  function stopActiveVhfPlayer() {
    if (activeVhfPlayer) activeVhfPlayer.stop();
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopActiveVhfPlayer(); });
  }

  function vhfPlaybackPlan(pattern) {
    const period = pattern.periodMs;
    const bursts = period !== null && period <= VHF_REPEAT_LIMIT_MS
      ? Math.max(2, Math.min(5, Math.floor(12000 / period)))
      : 1;
    const starts = [];
    for (let i = 0; i < bursts; i += 1) starts.push(i * (period || 0));
    const lastEnd = starts[starts.length - 1] + pattern.audibleMs;
    return { starts, totalMs: Math.min(VHF_MAX_PLAY_MS, lastEnd) + 250, cut: lastEnd > VHF_MAX_PLAY_MS };
  }

  function startVhfAudio(pattern, plan) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended' && ctx.resume) ctx.resume().catch(() => null);
    const t0 = ctx.currentTime + 0.08;
    const end = t0 + plan.totalMs / 1000;
    const master = ctx.createGain();
    master.gain.value = 0.5;
    master.connect(ctx.destination);

    // Receiver hiss: band-limited white noise, quiet enough that the beeps stand out.
    const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const samples = noise.getChannelData(0);
    for (let i = 0; i < samples.length; i += 1) samples[i] = Math.random() * 2 - 1;
    const hiss = ctx.createBufferSource();
    hiss.buffer = noise;
    hiss.loop = true;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 1500;
    band.Q.value = 0.7;
    const hissGain = ctx.createGain();
    hissGain.gain.value = 0.05;
    hiss.connect(band).connect(hissGain).connect(master);
    hiss.start(t0);
    hiss.stop(end);

    // The tone runs throughout; its gain opens for every pulse with short ramps so the edges do
    // not click.
    const tone = ctx.createOscillator();
    tone.type = 'sine';
    tone.frequency.value = VHF_TONE_HZ;
    const toneGain = ctx.createGain();
    toneGain.gain.setValueAtTime(0, t0);
    tone.connect(toneGain).connect(master);
    plan.starts.forEach(burstStart => {
      pattern.pulses.forEach(pulse => {
        const startMs = burstStart + pulse.start;
        if (startMs >= VHF_MAX_PLAY_MS) return;
        const on = t0 + startMs / 1000;
        const length = Math.min(pulse.duration, VHF_MAX_PLAY_MS - startMs) / 1000;
        const ramp = Math.min(0.002, length / 4);
        toneGain.gain.setValueAtTime(0, on);
        toneGain.gain.linearRampToValueAtTime(0.6, on + ramp);
        toneGain.gain.setValueAtTime(0.6, on + length - ramp);
        toneGain.gain.linearRampToValueAtTime(0, on + length);
      });
    });
    tone.start(t0);
    tone.stop(end);
    return { ctx, t0 };
  }

  function renderVhfPreview(field, host, state) {
    const required = ['vhf_num_of_packets_per_burst', 'vhf_single_pulse_duration_ms', 'vhf_time_between_packets_ms'];
    if (required.some(key => !host.getSetting(key))) return null;
    const row = el('div', 'panel-field panel-field-vhf-preview');
    const head = el('div', 'panel-field-head');
    head.appendChild(el('span', 'panel-field-label', field.label || 'Beacon sound'));
    row.appendChild(head);

    const box = el('div', 'panel-vhf');
    const controls = el('div', 'panel-vhf-controls');
    const play = el('button', 'secondary panel-vhf-play', 'Play');
    play.type = 'button';
    play.setAttribute('aria-pressed', 'false');
    const lamp = el('span', 'panel-vhf-lamp');
    lamp.setAttribute('aria-hidden', 'true');
    const status = el('span', 'panel-vhf-status', '');
    status.setAttribute('aria-live', 'polite');
    controls.appendChild(play);
    controls.appendChild(lamp);
    controls.appendChild(status);
    box.appendChild(controls);

    const track = el('div', 'panel-vhf-track');
    const playhead = el('div', 'panel-vhf-playhead hidden');
    const axis = el('div', 'panel-vhf-axis');
    const axisStart = el('span', null, '0');
    const axisEnd = el('span', null, '');
    axis.appendChild(axisStart);
    axis.appendChild(axisEnd);
    box.appendChild(track);
    box.appendChild(axis);
    const summary = el('div', 'panel-vhf-summary', '');
    box.appendChild(summary);
    row.appendChild(box);
    attachHelp(row, head, null, field.help, field.label || 'Beacon sound');

    let pattern = null;
    let signature = '';
    let pulseNodes = [];
    let player = null;

    function drawTrack() {
      track.innerHTML = '';
      pulseNodes = pattern.pulses.map(pulse => {
        const node = el('div', 'panel-vhf-pulse');
        node.style.left = `${(pulse.start / pattern.busyMs) * 100}%`;
        node.style.width = `${(pulse.duration / pattern.busyMs) * 100}%`;
        track.appendChild(node);
        return node;
      });
      track.appendChild(playhead);
      axisEnd.textContent = engine.formatMilliseconds(pattern.busyMs);
      track.setAttribute('role', 'img');
      track.setAttribute('aria-label', `One burst: ${engine.describeVhfBeacon(pattern)}`);
    }

    function setIdleStatus() {
      status.textContent = pattern && !pattern.enabled ? 'Beacon is off; this is how it will sound when on.' : '';
    }

    function stop() {
      if (!player) return;
      const current = player;
      player = null;
      if (activeVhfPlayer && activeVhfPlayer.owner === row) activeVhfPlayer = null;
      cancelAnimationFrame(current.frame);
      if (current.audio) current.audio.ctx.close().catch(() => null);
      play.textContent = 'Play';
      play.setAttribute('aria-pressed', 'false');
      row.classList.remove('is-playing');
      lamp.classList.remove('is-on');
      pulseNodes.forEach(node => node.classList.remove('is-lit'));
      playhead.classList.add('hidden');
      setIdleStatus();
    }

    function start() {
      stopActiveVhfPlayer();
      const plan = vhfPlaybackPlan(pattern);
      const audio = startVhfAudio(pattern, plan);
      const startedAt = performance.now() + 80;
      // The clock is the audio context's while it runs, so the lamp follows the sound; a context
      // the browser keeps suspended (no sound allowed) leaves the animation on the page clock.
      const now = () => (audio && audio.ctx.state === 'running'
        ? (audio.ctx.currentTime - audio.t0) * 1000
        : performance.now() - startedAt);
      player = { audio, frame: 0 };
      activeVhfPlayer = { owner: row, stop };
      play.textContent = 'Stop';
      play.setAttribute('aria-pressed', 'true');
      row.classList.add('is-playing');
      const tick = () => {
        if (!player) return;
        // Folding the panel, leaving the page or remounting the panels ends playback.
        // (A closed <details> hides its content without display: none in current Chrome, so
        // the check looks for a closed ancestor instead of a missing offsetParent.)
        if (!row.isConnected || row.closest('details:not([open]), .hidden')) { stop(); return; }
        const elapsed = now();
        if (elapsed >= plan.totalMs) { stop(); return; }
        let index = 0;
        for (let i = plan.starts.length - 1; i >= 0; i -= 1) {
          if (elapsed >= plan.starts[i]) { index = i; break; }
        }
        const within = elapsed - plan.starts[index];
        const inBurst = elapsed >= 0 && within <= pattern.busyMs;
        let lit = false;
        pattern.pulses.forEach((pulse, i) => {
          const on = inBurst && within >= pulse.start && within < pulse.start + pulse.duration;
          if (on) lit = true;
          pulseNodes[i].classList.toggle('is-lit', inBurst && within >= pulse.start);
        });
        lamp.classList.toggle('is-on', lit);
        playhead.classList.toggle('hidden', !inBurst);
        if (inBurst) playhead.style.left = `${Math.min(100, (within / pattern.busyMs) * 100)}%`;
        const burstLabel = plan.starts.length > 1 ? `Burst ${index + 1} of ${plan.starts.length}` : 'Burst';
        if (inBurst) {
          status.textContent = plan.cut ? `${burstLabel} (first ${VHF_MAX_PLAY_MS / 1000} s only)` : burstLabel;
        } else if (index + 1 < plan.starts.length) {
          status.textContent = `Next burst in ${((plan.starts[index + 1] - elapsed) / 1000).toFixed(1)} s`;
        } else {
          status.textContent = pattern.periodMs === null
            ? 'Interval is 0: no bursts follow.'
            : `Next burst in ${engine.formatDurationWords(Math.round(pattern.periodMs / 1000))}`;
        }
        player.frame = requestAnimationFrame(tick);
      };
      player.frame = requestAnimationFrame(tick);
    }

    play.addEventListener('click', () => (player ? stop() : start()));

    state.updaters.push(() => {
      const next = engine.vhfBeaconPattern(host.getValue);
      const nextSignature = JSON.stringify([next.count, next.pulseMs, next.gapMs, next.periodMs, next.nightPeriodMs, next.enabled]);
      summary.textContent = engine.describeVhfBeacon(next);
      if (nextSignature === signature) return;
      stop(); // an edit changes what is heard; start again from the new pattern
      pattern = next;
      signature = nextSignature;
      drawTrack();
      setIdleStatus();
    });
    state.searchable.push({ row, text: `${field.label || ''} beacon sound play pulses ${field.help || ''}`.toLowerCase() });
    return row;
  }

  function renderField(field, panel, host, inherited, state, inheritedReason) {
    if (field.control === 'status') return renderStatusField(field, host, state);
    if (field.control === 'vhf-preview') return renderVhfPreview(field, host, state);
    let keys = engine.fieldKeys(field);
    if (field.control === 'matrix') {
      field.__columns = (field.columns || []).filter(column => host.getSetting(column.key));
      keys = field.__columns.map(column => column.key);
      if (!keys.length) return null;
    }
    const primarySetting = keys.length ? host.getSetting(keys[0]) : null;
    if (keys.length && keys.some(key => !host.getSetting(key))) {
      return null; // not in this firmware's schema
    }
    const row = el('div', `panel-field panel-field-${field.control || 'value'}`);
    row.dataset.keys = keys.join(' ');
    const head = el('div', 'panel-field-head');
    const label = el('label', 'panel-field-label', fieldLabel(field, host));
    head.appendChild(label);
    const badge = el('span', 'panel-field-badge', 'changed');
    head.appendChild(badge);
    row.appendChild(head);
    const control = makeControl(field, primarySetting, host, `${panel.id}-${slug(fieldLabel(field, host))}`);
    if (control.focusable && keys.length === 1) {
      const id = `panel-${panel.id}-${slug(keys[0])}${field.control === 'byte' ? `-byte${field.byte}` : ''}`;
      control.focusable.id = id;
      label.htmlFor = id;
    }
    if (field.control === 'byte') row.dataset.byte = String(field.byte);
    row.appendChild(control.node);
    const help = fieldHelp(field, host);
    attachHelp(row, head, badge, help, fieldLabel(field, host));
    const reason = el('div', 'panel-field-reason', '');
    row.appendChild(reason);
    const warning = el('div', 'panel-field-warning', '');
    row.appendChild(warning);
    const error = el('div', 'panel-field-error', '');
    row.appendChild(error);

    const enabledWhen = mergeConditions(inherited, field.enabledWhen);
    const explicitReason = field.reason || inheritedReason || null;
    const updater = () => {
      const visible = engine.evaluateCondition(field.visibleWhen, host.getValue);
      row.classList.toggle('hidden', !visible);
      if (!visible) return;
      const enabled = engine.evaluateCondition(enabledWhen, host.getValue);
      control.setDisabled(!enabled);
      row.classList.toggle('panel-field-disabled', !enabled);
      reason.textContent = enabled ? '' : gateReason(enabledWhen, host, explicitReason);
      if (keys.length === 1) {
        control.update(host.getValue(keys[0]));
        const value = host.getValue(keys[0]);
        error.textContent = host.validate ? host.validate(keys[0], value) : '';
      } else {
        control.update();
      }
      const activeWarning = (field.warnings || []).find(item => engine.evaluateCondition(item.when, host.getValue));
      // A warning's text may be a function of the current values (e.g. a duration it quotes).
      warning.textContent = !activeWarning ? ''
        : typeof activeWarning.text === 'function' ? activeWarning.text(host.getValue, engine) : activeWarning.text;
      badge.classList.toggle('visible', keys.some(key => host.isPending(key)));
    };
    state.updaters.push(updater);
    keys.forEach(key => {
      if (field.control === 'byte' && state.fieldElements.has(key)) return; // jump to the first byte of an array
      state.fieldElements.set(key, row);
    });
    state.searchable.push({ row, text: `${fieldLabel(field, host)} ${help} ${keys.join(' ')}`.toLowerCase() });
    return row;
  }

  function mergeConditions(...conditions) {
    const present = conditions.filter(condition => condition !== undefined && condition !== null);
    if (!present.length) return null;
    return present.length === 1 ? present[0] : { all: present };
  }

  function renderFields(fields, panel, host, inherited, state, inheritedReason = null, insideGroup = false) {
    const fragment = document.createDocumentFragment();
    (fields || []).forEach(field => {
      if (Array.isArray(field.fields)) {
        const nested = insideGroup;
        const group = el('details', `panel-group${field.advanced ? ' panel-group-advanced' : ''}${nested ? ' panel-group-nested' : ''}`);
        group.open = !field.advanced;
        const summary = el('summary', 'panel-group-title', field.group);
        group.appendChild(summary);
        if (field.help) group.appendChild(el('p', 'panel-group-help', field.help));
        if (field.summary) {
          const line = el('p', 'panel-group-summary', '');
          group.appendChild(line);
          state.updaters.push(() => {
            line.textContent = field.summary === 'fix-quality'
              ? engine.describeFixQuality(host.getValue)
              : '';
          });
        }
        const inner = el('div', 'panel-fields');
        inner.appendChild(renderFields(field.fields, panel, host, mergeConditions(inherited, field.enabledWhen), state, field.reason || inheritedReason, true));
        group.appendChild(inner);
        if (inner.children.length) fragment.appendChild(group);
        return;
      }
      const row = renderField(field, panel, host, inherited, state, inheritedReason);
      if (row) fragment.appendChild(row);
    });
    return fragment;
  }

  // ---- panel ------------------------------------------------------------------------

  function makeDayBar() {
    const bar = el('div', 'panel-daybar hidden');
    const track = el('div', 'panel-daybar-track');
    bar.appendChild(track);
    const labels = el('div', 'panel-daybar-labels');
    ['00', '06', '12', '18', '24'].forEach(text => labels.appendChild(el('span', null, text)));
    bar.appendChild(labels);
    const legend = el('div', 'panel-daybar-legend', '');
    bar.appendChild(legend);
    return {
      bar,
      update(show, start1, start2, interval1, interval2, verb) {
        bar.classList.toggle('hidden', !show);
        if (!show) return;
        track.innerHTML = '';
        engine.daySegments(start1, start2).forEach(segment => {
          const seg = el('div', 'panel-daybar-seg');
          seg.style.left = `${segment.left}%`;
          seg.style.width = `${segment.width}%`;
          track.appendChild(seg);
        });
        legend.textContent = `Shaded: ${engine.formatUtcHour(start1)} to ${engine.formatUtcHour(start2)} UTC, ${verb} every ${engine.formatDurationWords(interval1)}. Unshaded: every ${engine.formatDurationWords(interval2)}.`;
      },
    };
  }

  function renderScheduleExtras(panel, host, state, body, cfg) {
    const summary = el('p', 'panel-summary', '');
    const dayBar = makeDayBar();
    body.appendChild(summary);
    body.appendChild(dayBar.bar);
    state.updaters.push(() => {
      summary.textContent = engine.describeSchedule(host.getValue, cfg, {
        localTime: hour => (host.formatLocalTime ? host.formatLocalTime(hour) : null),
      });
      const enabled = !cfg.enabledKey || !host.getSetting(cfg.enabledKey) || engine.toBool(host.getValue(cfg.enabledKey));
      const multiple = enabled && host.getSetting(cfg.multipleKey) && engine.toBool(host.getValue(cfg.multipleKey));
      dayBar.update(Boolean(multiple), host.getValue(cfg.start1Key), host.getValue(cfg.start2Key),
        host.getValue(cfg.interval1Key), host.getValue(cfg.interval2Key), (cfg.verb || 'send').toLowerCase());
    });
  }

  function renderPositioningExtras(panel, host, state, body) {
    const summary = el('p', 'panel-summary', '');
    const bar = el('div', 'panel-daybar hidden');
    const track = el('div', 'panel-daybar-track');
    bar.appendChild(track);
    const labels = el('div', 'panel-daybar-labels');
    ['00', '06', '12', '18', '24'].forEach(text => labels.appendChild(el('span', null, text)));
    bar.appendChild(labels);
    const legend = el('div', 'panel-daybar-legend', '');
    bar.appendChild(legend);
    body.appendChild(summary);
    body.appendChild(bar);
    state.updaters.push(() => {
      summary.textContent = engine.describePositioning(host.getValue, {
        localTime: hour => (host.formatLocalTime ? host.formatLocalTime(hour) : null),
      });
      const multiple = host.getSetting('ublox_multiple_intervals') && engine.toBool(host.getValue('ublox_multiple_intervals'));
      bar.classList.toggle('hidden', !multiple);
      if (!multiple) return;
      track.innerHTML = '';
      const start1 = host.getValue('ublox_interval1_start');
      const start2 = host.getValue('ublox_interval2_start');
      engine.daySegments(start1, start2).forEach(segment => {
        const seg = el('div', 'panel-daybar-seg');
        seg.style.left = `${segment.left}%`;
        seg.style.width = `${segment.width}%`;
        track.appendChild(seg);
      });
      const d1 = engine.formatDurationWords(host.getValue('ublox_send_interval'));
      const d2 = engine.formatDurationWords(host.getValue('ublox_send_interval_2'));
      legend.textContent = `Shaded: ${engine.formatUtcHour(start1)} to ${engine.formatUtcHour(start2)} UTC, every ${d1}. Unshaded: every ${d2}.`;
    });
  }

  function renderPanel(panel, host, state) {
    // A panel for a feature the loaded schema lacks, or that the host says the connected
    // firmware does not have, is left out altogether.
    if ((panel.requires || []).some(key => !host.getSetting(key))) return null;
    if (panel.minFirmware && typeof host.firmwareSupports === 'function' && !host.firmwareSupports(panel.minFirmware)) return null;
    const card = el('details', 'section section-card panel-card');
    card.id = `panel-${panel.id}`;
    card.open = false; // every panel starts folded, whatever was open before
    const title = el('summary', 'section-card-title');
    const icon = el('span', `icon ${panel.icon || 'location-dot'}`);
    icon.setAttribute('aria-hidden', 'true');
    title.appendChild(icon);
    title.appendChild(document.createTextNode(panel.title));
    if (panel.beta) title.appendChild(el('span', 'panel-beta-tag', 'beta'));
    card.appendChild(title);
    const body = el('div', 'section-card-body panel-body');
    if (panel.description) body.appendChild(el('p', 'panel-description', panel.description));
    if (panel.summary === 'positioning') {
      renderPositioningExtras(panel, host, state, body);
    } else if (panel.summary && typeof panel.summary === 'object' && panel.summary.type === 'schedule') {
      renderScheduleExtras(panel, host, state, body, panel.summary);
    } else if (panel.summary) {
      const summary = el('p', 'panel-summary', '');
      body.appendChild(summary);
      state.updaters.push(() => {
        let text = '';
        if (panel.summary === 'network') {
          text = engine.describeNetwork(host.getValue, { options: key => (host.getOptions ? host.getOptions(key) : null) });
        } else if (panel.summary === 'device') {
          text = engine.describeDevice(host.getValue, { pinDigits: value => (host.pinDigits ? host.pinDigits(value) : '') });
        } else if (panel.summary === 'data') {
          const matrix = (panel.fields || []).find(field => field.control === 'matrix');
          text = matrix ? engine.describeDataFlags(host.getValue, portRows(host), matrix.__columns || []) : '';
        } else if (panel.summary === 'lp0') {
          text = engine.describeLp0(host.getValue);
        }
        summary.textContent = text;
        summary.classList.toggle('hidden', !text);
      });
    }
    const fields = el('div', 'panel-fields');
    fields.appendChild(renderFields(panel.fields, panel, host, null, state));
    body.appendChild(fields);
    if (host.getDefault) {
      const actions = el('div', 'panel-actions');
      const reset = el('button', 'secondary panel-reset', 'Reset this panel to defaults');
      reset.type = 'button';
      reset.title = 'Loads the firmware defaults for every setting in this panel into the pending changes. Nothing is written until you review and apply.';
      reset.addEventListener('click', () => {
        const keys = new Set();
        engine.walkFields(panel.fields, field => {
          engine.fieldKeys(field).forEach(key => keys.add(key));
          (field.__columns || []).forEach(column => keys.add(column.key));
        });
        let count = 0;
        keys.forEach(key => {
          if (!host.getSetting(key)) return;
          const value = host.getDefault(key);
          if (value === null || value === undefined) return;
          host.setValue(key, String(value));
          count += 1;
        });
        if (host.notify) host.notify(`Defaults loaded for ${count} setting${count === 1 ? '' : 's'} in ${panel.title}. Review and apply to write them.`);
      });
      actions.appendChild(reset);
      body.appendChild(actions);
    }
    card.appendChild(body);
    // One panel open at a time: opening this one folds the others.
    card.addEventListener('toggle', () => {
      if (!card.open) return;
      state.panelCards.forEach(other => { if (other.card !== card) other.card.open = false; });
    });
    state.panelCards.push({ panel, card });
    return fields.children.length ? card : null;
  }

  function mount(container, definitions, host) {
    stopActiveVhfPlayer();
    container.innerHTML = '';
    const state = { container, host, updaters: [], fieldElements: new Map(), searchable: [], panelCards: [] };
    const panels = Array.isArray(definitions) ? definitions : (definitions && definitions.panels) || [];
    panels.forEach(panel => {
      const card = renderPanel(panel, host, state);
      if (card) container.appendChild(card);
    });
    mounted = state;
    refresh();
    return container.children.length;
  }

  function refresh() {
    if (!mounted) return;
    mounted.updaters.forEach(update => update());
  }

  function unmount() {
    stopActiveVhfPlayer();
    if (mounted) mounted.container.innerHTML = '';
    mounted = null;
  }

  // The field element that edits a setting key, if a mounted panel has one.
  function locate(key) {
    return mounted ? mounted.fieldElements.get(key) || null : null;
  }

  // Show only fields matching the query (label, help or key); open what contains a match.
  // An empty query restores everything and folds every panel again.
  function filter(query) {
    if (!mounted) return 0;
    const text = String(query || '').trim().toLowerCase();
    const terms = text.split(/\s+/).filter(Boolean);
    let matches = 0;
    mounted.searchable.forEach(({ row, text: haystack }) => {
      const hit = !terms.length || terms.every(term => haystack.includes(term));
      row.classList.toggle('panel-search-miss', !hit);
      if (hit && terms.length) matches += 1;
    });
    mounted.panelCards.forEach(({ panel, card }) => {
      const visibleRows = card.querySelectorAll('.panel-field:not(.panel-search-miss)').length;
      card.classList.toggle('hidden', terms.length > 0 && visibleRows === 0);
      if (terms.length) {
        card.open = visibleRows > 0;
        card.querySelectorAll('details.panel-group').forEach(group => {
          const inner = group.querySelectorAll('.panel-field:not(.panel-search-miss)').length;
          group.classList.toggle('hidden', inner === 0);
          if (inner) group.open = true;
        });
      } else {
        card.open = false;
        card.querySelectorAll('details.panel-group').forEach(group => {
          group.classList.remove('hidden');
          group.open = !group.classList.contains('panel-group-advanced');
        });
      }
    });
    return matches;
  }

  window.PanelRenderer = { mount, refresh, unmount, locate, filter };
}());
