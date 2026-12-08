import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const script = readFileSync(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');

function createService() {
  const sheets = new Map();
  const scriptProperties = new Map([['ADMIN_PASSWORD', 'a sufficiently long admin password']]);
  let uuid = 0;

  class Sheet {
    constructor(name) {
      this.name = name;
      this.rows = [];
    }

    getDataRange() {
      return { getValues: () => this.rows.map((row) => [...row]) };
    }

    getRange(row, column, rowCount = 1, columnCount = 1) {
      return {
        setValues: (values) => {
          values.forEach((valuesRow, rowOffset) => {
            const targetRow = row - 1 + rowOffset;
            while (this.rows.length <= targetRow) this.rows.push([]);
            valuesRow.forEach((value, columnOffset) => {
              this.rows[targetRow][column - 1 + columnOffset] = value;
            });
          });
        },
        setValue: (value) => {
          while (this.rows.length < row) this.rows.push([]);
          while (this.rows[row - 1].length < column) this.rows[row - 1].push('');
          this.rows[row - 1][column - 1] = value;
        },
        getValues: () => Array.from({ length: rowCount }, (_, rowOffset) =>
          Array.from({ length: columnCount }, (_, columnOffset) =>
            this.rows[row - 1 + rowOffset]?.[column - 1 + columnOffset] ?? '',
          ),
        ),
        setNumberFormat() {},
      };
    }

    appendRow(row) {
      this.rows.push([...row]);
    }

    deleteRow(row) {
      this.rows.splice(row - 1, 1);
    }

    deleteColumn(column) {
      this.rows.forEach((row) => row.splice(column - 1, 1));
    }

    getLastColumn() {
      return this.rows.reduce((lastColumn, row) => Math.max(lastColumn, row.length), 0);
    }

    getMaxRows() { return 1000; }
    setFrozenRows() {}
  }

  const spreadsheet = {
    getSheetByName: (name) => sheets.get(name) || null,
    insertSheet: (name) => {
      const sheet = new Sheet(name);
      sheets.set(name, sheet);
      return sheet;
    },
  };
  const context = {
    SpreadsheetApp: { getActiveSpreadsheet: () => spreadsheet },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (key) => scriptProperties.get(key) || null,
      setProperty: (key, value) => scriptProperties.set(key, value),
    }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { getUuid: () => `uuid-${++uuid}` },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (content) => ({
        content,
        setMimeType() { return this; },
        getContent() { return this.content; },
      }),
    },
  };
  runInNewContext(script, context);
  context.setupSheets();

  function addInvitation(id, primary, code, guestNames = [primary], allocatedSeats = 2) {
    sheets.get('INVITATIONS').appendRow([id, primary, code, 'Family', allocatedSeats, '2026-01-01T00:00:00.000Z']);
    guestNames.forEach((name, index) => sheets.get('INVITED_GUESTS').appendRow([
      `${id}-G${index + 1}`,
      id,
      name,
      index === 0 ? 'Primary Guest' : 'Companion',
      '',
    ]));
  }

  function post(payload) {
    const output = context.doPost({ parameter: { payload: JSON.stringify(payload) } });
    return JSON.parse(output.getContent());
  }

  return {
    sheets,
    addInvitation,
    post,
    properties: scriptProperties,
    get: context.doGet,
    setup: context.setupSheets,
    isRsvpOpen: context.isRsvpOpen_,
  };
}

test('setup removes legacy companion guests and responses while retaining primary records', () => {
  const service = createService();
  service.properties.delete('COMPANION_GUEST_MIGRATION_V1');
  service.addInvitation('WED-001', 'Jordan Lee', 'private-001', ['Jordan Lee', 'Taylor Lee']);
  const responseSheet = service.sheets.get('RSVP_RESPONSES');
  responseSheet.rows = [
    ['response_id', 'invitation_id', 'guest_id', 'guest_name', 'attendance_status', 'dietary_restrictions', 'contact_number', 'submitted_at'],
    ['R-001', 'WED-001', 'WED-001-G1', 'Jordan Lee', 'attending', '', '+639171234567', '2026-11-19T10:00:00.000Z'],
    ['R-002', 'WED-001', 'WED-001-G2', 'Taylor Lee', 'attending', '', '', '2026-11-19T10:00:00.000Z'],
  ];

  service.setup();

  assert.deepEqual(responseSheet.rows[0], [
    'response_id', 'invitation_id', 'guest_id', 'guest_name', 'attendance_status', 'contact_number', 'submitted_at',
  ]);
  assert.deepEqual(responseSheet.rows.slice(1).map((row) => row[2]), ['WED-001-G1']);
  assert.deepEqual(service.sheets.get('INVITED_GUESTS').rows.slice(1).map((row) => row[2]), ['Jordan Lee']);
  assert.equal(service.sheets.get('INVITATIONS').rows[1][4], 3);
});

test('name lookup returns matching invitations without exposing invitation codes', () => {
  const service = createService();
  service.addInvitation('WED-001', 'Tony Stark', 'private-001');
  service.addInvitation('WED-002', 'Steve Rogers', 'private-002');

  const result = JSON.parse(service.get({ parameter: { action: 'lookup', q: 'tOn' } }).getContent());

  assert.equal(result.ok, true);
  assert.equal(result.data.invitations.length, 1);
  assert.equal(result.data.invitations[0].invitation_id, 'WED-001');
  assert.equal('invitation_code' in result.data.invitations[0], false);
});

test('legacy unclassified invitations retain an existing two-seat allocation', () => {
  const service = createService();
  service.addInvitation('WED-LEGACY', 'Mia Santos', 'private-mia', ['Mia Santos', 'Noah Santos'], 2);
  service.sheets.get('INVITATIONS').rows[1][3] = '';

  const verified = service.post({
    action: 'verify_invitation',
    invitation_id: 'WED-LEGACY',
    invitation_code: 'private-mia',
  });

  assert.equal(verified.ok, true);
  assert.equal(verified.data.invitation.allocated_seats, 2);
  assert.equal(verified.data.invitation.guests.length, 2);
});

test('admin dashboard identifies the invitation with invalid guest data', () => {
  const service = createService();
  service.addInvitation('WED-BAD', 'Tony Stark', 'private-bad', ['Tony Stark', 'Pepper Potts', 'Rhodey'], 2);

  const result = service.post({
    action: 'admin_dashboard',
    admin_password: 'a sufficiently long admin password',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'seat_mismatch');
  assert.match(result.error, /WED-BAD/);
  assert.match(result.error, /allocated_seats=2/);
  assert.match(result.error, /Companion: 2/);
});

test('RSVP tracks primary and companion responses independently without duplicate rows', () => {
  const service = createService();
  service.addInvitation('WED-001', 'Tony Stark', 'private-001');
  service.addInvitation('WED-002', 'Steve Rogers', 'private-002');
  const payload = {
    action: 'submit_rsvp',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
    attendance_status: 'attending',
    bring_companion: true,
    companion_name: 'Pepper Potts',
    companion_attendance_status: 'attending',
    contact_number: '+639171234567',
  };

  const first = service.post(payload);
  assert.equal(first.ok, true);
  assert.deepEqual(first.data.responses.map((response) => response.guest_name), ['Tony Stark', 'Pepper Potts']);
  assert.deepEqual(first.data.responses.map((response) => response.attendance_status), ['attending', 'attending']);
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 3);

  const verified = service.post({
    action: 'verify_invitation',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.data.invitation.contact_number, '+639171234567');
  assert.equal(verified.data.invitation.guests[1].guest_name, 'Pepper Potts');
  assert.equal(verified.data.invitation.guests[1].rsvp_status, 'attending');

  const renamed = service.post({ ...payload, companion_name: 'Pepper Parker' });
  assert.equal(renamed.ok, false);
  assert.equal(renamed.code, 'invalid_companion');
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 3);
  assert.equal(service.sheets.get('INVITED_GUESTS').rows.find((row) => row[0] === first.data.responses[1].guest_id)[2], 'Pepper Potts');

  const companionDeclines = service.post({ ...payload, companion_name: 'Pepper Potts', companion_attendance_status: 'declined' });
  assert.equal(companionDeclines.ok, true);
  assert.deepEqual(companionDeclines.data.responses.map((response) => response.attendance_status), ['attending', 'declined']);
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 3);

  const companionAttendsAlone = service.post({
    ...payload,
    attendance_status: 'declined',
    companion_name: 'Pepper Potts',
    companion_attendance_status: 'attending',
  });
  assert.equal(companionAttendsAlone.ok, true);
  assert.deepEqual(companionAttendsAlone.data.responses.map((response) => response.attendance_status), ['declined', 'attending']);
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 3);

  const dashboard = service.post({ action: 'admin_dashboard', admin_password: 'a sufficiently long admin password' });
  assert.equal(dashboard.data.summary.attending, 1);
  assert.equal(dashboard.data.summary.declined, 1);
  assert.equal(dashboard.data.summary.pending, 1);
});

test('RSVP requires a mobile number and companion name and rejects duplicate names', () => {
  const service = createService();
  service.addInvitation('WED-001', 'Tony Stark', 'private-001');
  const payload = {
    action: 'submit_rsvp',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
    attendance_status: 'attending',
    bring_companion: true,
    companion_name: 'Pepper Potts',
    contact_number: '+639171234567',
  };

  const missingMobile = service.post({ ...payload, contact_number: '' });
  assert.equal(missingMobile.ok, false);
  assert.equal(missingMobile.code, 'invalid_input');

  const missingCompanion = service.post({ ...payload, companion_name: '' });
  assert.equal(missingCompanion.ok, false);
  assert.equal(missingCompanion.code, 'invalid_input');

  const multipleCompanionNames = service.post({ ...payload, companion_name: 'Pepper Potts, Rhodey' });
  assert.equal(multipleCompanionNames.ok, false);
  assert.equal(multipleCompanionNames.code, 'invalid_input');

  const missingAttendance = service.post({ ...payload, attendance_status: '' });
  assert.equal(missingAttendance.ok, false);
  assert.equal(missingAttendance.code, 'invalid_status');

  const duplicateGuest = service.post({ ...payload, companion_name: 'Tony Stark' });
  assert.equal(duplicateGuest.ok, false);
  assert.equal(duplicateGuest.code, 'duplicate_guest');

  const noCompanion = service.post({ ...payload, bring_companion: false, companion_name: '' });
  assert.equal(noCompanion.ok, true);
  assert.equal(noCompanion.data.responses.length, 1);
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 2);
  assert.equal(service.sheets.get('INVITED_GUESTS').rows.length, 2);

  const declineWithoutMobile = service.post({
    ...payload,
    attendance_status: 'declined',
    bring_companion: false,
    companion_name: '',
    contact_number: '',
  });
  assert.equal(declineWithoutMobile.ok, true);
  assert.equal(declineWithoutMobile.data.responses[0].attendance_status, 'declined');
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows[1][5], '');
});

test('a declining primary guest cannot register a new attending companion', () => {
  const service = createService();
  service.addInvitation('WED-001', 'Tony Stark', 'private-001', ['Tony Stark'], 2);
  const result = service.post({
    action: 'submit_rsvp',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
    attendance_status: 'declined',
    registered_companions: [],
    new_companion_names: ['Pepper Potts'],
    contact_number: '',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid_companion');
  assert.deepEqual(service.sheets.get('INVITED_GUESTS').rows.slice(1).map((row) => row[2]), ['Tony Stark']);
});

test('RSVP requires a separate accept or decline for a registered companion', () => {
  const service = createService();
  service.addInvitation('WED-001', 'Tony Stark', 'private-001', ['Tony Stark', 'Pepper Potts']);

  const missingCompanionDecision = service.post({
    action: 'submit_rsvp',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
    attendance_status: 'declined',
    bring_companion: true,
    companion_name: 'Pepper Potts',
    contact_number: '',
  });
  assert.equal(missingCompanionDecision.ok, false);
  assert.equal(missingCompanionDecision.code, 'invalid_companion');
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 1);

  const presetCompanionAttends = service.post({
    action: 'submit_rsvp',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
    attendance_status: 'declined',
    registered_companions: [{
      guest_id: 'WED-001-G2',
      guest_name: 'Pepper Potts',
      attendance_status: 'attending',
    }],
    new_companion_names: [],
    contact_number: '',
  });
  assert.equal(presetCompanionAttends.ok, true);
  assert.deepEqual(presetCompanionAttends.data.responses.map((response) => response.attendance_status), ['declined', 'attending']);
});

test('admin can add or rename one companion without confirming their RSVP', () => {
  const service = createService();
  service.addInvitation('WED-001', 'Tony Stark', 'private-001', ['Tony Stark'], 1);
  const admin = { admin_password: 'a sufficiently long admin password' };
  const setCompanion = (companionName) => service.post({
    ...admin,
    action: 'admin_set_companion',
    invitation_id: 'WED-001',
    companion_name: companionName,
  });

  const added = setCompanion('Pepper Potts');
  assert.equal(added.ok, true);
  assert.equal(added.data.created, true);
  assert.equal(service.sheets.get('INVITED_GUESTS').rows.length, 3);
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 1);
  assert.equal(service.sheets.get('INVITATIONS').rows[1][4], 3);

  const verified = service.post({
    action: 'verify_invitation',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
  });
  assert.equal(verified.data.invitation.guests[1].rsvp_status, '');

  const guestRename = service.post({
    action: 'submit_rsvp',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
    attendance_status: 'attending',
    registered_companions: [{
      guest_id: added.data.guest_id,
      guest_name: 'Pepper Parker',
      attendance_status: 'attending',
    }],
    new_companion_names: [],
    contact_number: '+639171234567',
  });
  assert.equal(guestRename.ok, false);
  assert.equal(guestRename.code, 'invalid_companion');
  assert.equal(service.sheets.get('INVITED_GUESTS').rows[2][2], 'Pepper Potts');

  const renamed = setCompanion('Pepper Parker');
  assert.equal(renamed.ok, true);
  assert.equal(renamed.data.created, false);
  assert.equal(renamed.data.guest_id, added.data.guest_id);
  assert.equal(service.sheets.get('INVITED_GUESTS').rows.length, 3);
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 1);

  const accepted = service.post({
    action: 'submit_rsvp',
    invitation_id: 'WED-001',
    invitation_code: 'private-001',
    attendance_status: 'declined',
    bring_companion: true,
    companion_name: 'Pepper Parker',
    companion_attendance_status: 'attending',
    contact_number: '+639171234567',
  });
  assert.equal(accepted.ok, true);

  const edited = setCompanion('Pepper Stark');
  assert.equal(edited.ok, true);
  assert.equal(edited.data.created, false);
  assert.equal(service.sheets.get('INVITED_GUESTS').rows.length, 3);
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows.length, 3);
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows[2][3], 'Pepper Stark');
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows[2][4], 'attending');
  assert.equal(service.sheets.get('RSVP_RESPONSES').rows[1][4], 'declined');
});

test('RSVP submissions are not limited by a seat count', () => {
  const service = createService();
  for (let index = 1; index <= 31; index += 1) {
    service.addInvitation(`WED-${String(index).padStart(3, '0')}`, `Guest ${index}`, `private-${index}`);
  }
  for (let index = 1; index <= 30; index += 1) {
    const id = `WED-${String(index).padStart(3, '0')}`;
    const result = service.post({
      action: 'submit_rsvp',
      invitation_id: id,
      invitation_code: `private-${index}`,
      attendance_status: 'attending',
      bring_companion: true,
      companion_name: `Companion ${index}`,
      contact_number: `+6391712345${String(index).padStart(2, '0')}`,
    });
    assert.equal(result.ok, true);
  }
  assert.equal(service.post({
    action: 'submit_rsvp',
    invitation_id: 'WED-031',
    invitation_code: 'private-31',
    attendance_status: 'attending',
    bring_companion: false,
    contact_number: '+639171234599',
  }).ok, true);
});

test('RSVP remains open without a configured deadline', () => {
  const service = createService();
  assert.equal(service.isRsvpOpen(new Date('2026-11-30T23:59:59.999+08:00')), true);
  assert.equal(service.isRsvpOpen(new Date('2026-12-01T00:00:00.000+08:00')), true);
  assert.equal(service.isRsvpOpen(new Date('2027-01-01T00:00:00.000+08:00')), true);
});

test('invitation codes can be reused across multiple invitation IDs', () => {
  const service = createService();
  const admin = { admin_password: 'a sufficiently long admin password' };
  const createInvitation = (name, code) => service.post({
    ...admin,
    action: 'admin_create_invitation',
    primary_guest_name: name,
    invitation_code: code,
    guest_names: [name],
  });
  const first = createInvitation('Tony Stark', 'shared-code');
  const second = createInvitation('Steve Rogers', 'private-002');
  const edited = service.post({
    ...admin,
    action: 'admin_edit_invitation',
    invitation_id: second.data.invitation_id,
    primary_guest_name: 'Steve Rogers',
    guest_type: 'Family',
    invitation_code: 'shared-code',
  });
  const third = createInvitation('Bruce Wayne', 'shared-code');

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(edited.ok, true);
  assert.equal(third.ok, true);
  assert.notEqual(first.data.invitation_id, second.data.invitation_id);
  assert.notEqual(first.data.invitation_id, third.data.invitation_id);

  const dashboard = service.post({ ...admin, action: 'admin_dashboard' });
  assert.equal(dashboard.ok, true);
  assert.equal(dashboard.data.invitations.length, 3);
  for (const invitation of [first, second, third]) {
    const verified = service.post({
      action: 'verify_invitation',
      invitation_id: invitation.data.invitation_id,
      invitation_code: 'shared-code',
    });
    assert.equal(verified.ok, true);
  }
});

test('invitation creation allows one named guest and admin actions require authentication', () => {
  const service = createService();
  const headers = { admin_password: 'a sufficiently long admin password' };
  const tooManyGuests = service.post({
    ...headers,
    action: 'admin_create_invitation',
    primary_guest_name: 'Tony Stark',
    invitation_code: 'private-001',
    guest_names: ['Tony Stark', 'Pepper Potts'],
  });
  assert.equal(tooManyGuests.ok, false);
  assert.equal(tooManyGuests.code, 'invalid_guests');

  const created = service.post({
    ...headers,
    action: 'admin_create_invitation',
    primary_guest_name: 'Tony Stark',
    invitation_code: 'private-001',
    guest_names: ['Tony Stark'],
  });
  assert.equal(created.ok, true);
  assert.equal(service.sheets.get('INVITATIONS').rows[1][4], 1);

  const unauthorizedAdmin = service.post({ action: 'admin_dashboard', admin_password: 'wrong-password' });
  assert.equal(unauthorizedAdmin.ok, false);
  assert.equal(unauthorizedAdmin.code, 'unauthorized');
});

test('unclassified invitations are standard one-person invitations', () => {
  const service = createService();
  const admin = { admin_password: 'a sufficiently long admin password' };
  const created = service.post({
    ...admin,
    action: 'admin_create_invitation',
    primary_guest_name: 'Mia Santos',
    invitation_code: 'private-mia',
    guest_names: ['Mia Santos'],
  });
  const invitationId = created.data.invitation_id;
  assert.equal(created.ok, true);
  assert.equal(service.sheets.get('INVITATIONS').rows[1][3], '');
  assert.equal(service.sheets.get('INVITATIONS').rows[1][4], 1);

  const addedByAdmin = service.post({
    ...admin,
    action: 'admin_set_companion',
    invitation_id: invitationId,
    companion_name: 'Noah Santos',
  });
  assert.equal(addedByAdmin.ok, false);
  assert.equal(addedByAdmin.code, 'guest_not_allowed');

  const addedAtRsvp = service.post({
    action: 'submit_rsvp',
    invitation_id: invitationId,
    invitation_code: 'private-mia',
    attendance_status: 'attending',
    registered_companions: [],
    new_companion_names: ['Noah Santos'],
    contact_number: '+639171234567',
  });
  assert.equal(addedAtRsvp.ok, false);
  assert.equal(addedAtRsvp.code, 'guest_not_allowed');
});

test('admins can configure additional guest permission per invitation', () => {
  const service = createService();
  const admin = { admin_password: 'a sufficiently long admin password' };
  const created = service.post({
    ...admin,
    action: 'admin_create_invitation',
    primary_guest_name: 'Mia Santos',
    guest_type: 'Friend',
    invitation_code: 'private-mia',
    guest_names: ['Mia Santos'],
    allow_additional_guest: false,
  });
  assert.equal(created.ok, true);
  const invitationId = created.data.invitation_id;
  assert.equal(service.sheets.get('INVITATIONS').rows[1][4], 1);

  const addGuestAsInvitee = service.post({
    action: 'submit_rsvp',
    invitation_id: invitationId,
    invitation_code: 'private-mia',
    attendance_status: 'attending',
    bring_companion: true,
    companion_name: 'Noah Santos',
    contact_number: '+639171234567',
  });
  assert.equal(addGuestAsInvitee.ok, false);
  assert.equal(addGuestAsInvitee.code, 'guest_not_allowed');

  const oneGuestRsvp = service.post({
    action: 'submit_rsvp',
    invitation_id: invitationId,
    invitation_code: 'private-mia',
    attendance_status: 'attending',
    bring_companion: false,
    companion_name: '',
    contact_number: '+639171234567',
  });
  assert.equal(oneGuestRsvp.ok, true);
  assert.equal(oneGuestRsvp.data.responses.length, 1);

  const allowAdditionalGuest = service.post({
    ...admin,
    action: 'admin_edit_invitation',
    invitation_id: invitationId,
    primary_guest_name: 'Mia Santos',
    guest_type: 'Friend',
    invitation_code: 'private-mia',
    allow_additional_guest: true,
  });
  assert.equal(allowAdditionalGuest.ok, true);
  assert.equal(service.sheets.get('INVITATIONS').rows[1][4], 2);

  const twoGuestRsvp = service.post({
    action: 'submit_rsvp',
    invitation_id: invitationId,
    invitation_code: 'private-mia',
    attendance_status: 'attending',
    bring_companion: true,
    companion_name: 'Noah Santos',
    contact_number: '+639171234567',
  });
  assert.equal(twoGuestRsvp.ok, true);
  assert.equal(twoGuestRsvp.data.responses.length, 2);

  const disallowWithRegisteredGuest = service.post({
    ...admin,
    action: 'admin_edit_invitation',
    invitation_id: invitationId,
    primary_guest_name: 'Mia Santos',
    guest_type: 'Friend',
    invitation_code: 'private-mia',
    allow_additional_guest: false,
  });
  assert.equal(disallowWithRegisteredGuest.ok, false);
  assert.equal(disallowWithRegisteredGuest.code, 'seat_mismatch');
  assert.equal(service.sheets.get('INVITATIONS').rows[1][4], 2);
});

test('Family Guest invitations allow up to three total guests and account for registered companions', () => {
  const service = createService();
  const admin = { admin_password: 'a sufficiently long admin password' };
  const created = service.post({
    ...admin,
    action: 'admin_create_invitation',
    primary_guest_name: 'Mia Santos',
    guest_type: 'Family Guest',
    invitation_code: 'family-mia',
    guest_names: ['Mia Santos'],
    allow_additional_guest: false,
  });
  assert.equal(created.ok, true);
  const invitationId = created.data.invitation_id;
  assert.equal(service.sheets.get('INVITATIONS').rows[1][4], 3);

  const registered = service.post({
    ...admin,
    action: 'admin_set_companion',
    invitation_id: invitationId,
    companion_name: 'Noah Santos',
  });
  assert.equal(registered.ok, true);

  const basePayload = {
    action: 'submit_rsvp',
    invitation_id: invitationId,
    invitation_code: 'family-mia',
    attendance_status: 'attending',
    registered_companions: [{
      guest_id: registered.data.guest_id,
      guest_name: 'Noah Santos',
      attendance_status: 'declined',
    }],
    contact_number: '+639171234567',
  };
  const tooMany = service.post({ ...basePayload, new_companion_names: ['Ava Santos', 'Liam Santos'] });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'guest_not_allowed');
  assert.equal(service.sheets.get('INVITED_GUESTS').rows.length, 3);

  const accepted = service.post({ ...basePayload, new_companion_names: ['Ava Santos'] });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.data.responses.map((guest) => guest.guest_name), ['Mia Santos', 'Noah Santos', 'Ava Santos']);
  assert.deepEqual(accepted.data.responses.map((guest) => guest.attendance_status), ['attending', 'declined', 'attending']);
  assert.equal(service.sheets.get('INVITED_GUESTS').rows.length, 4);
});

test('Family Guest invitations without pre-registered companions can add two', () => {
  const service = createService();
  const admin = { admin_password: 'a sufficiently long admin password' };
  const created = service.post({
    ...admin,
    action: 'admin_create_invitation',
    primary_guest_name: 'Mia Santos',
    guest_type: 'Family Guest',
    invitation_code: 'family-mia',
    guest_names: ['Mia Santos'],
  });
  const result = service.post({
    action: 'submit_rsvp',
    invitation_id: created.data.invitation_id,
    invitation_code: 'family-mia',
    attendance_status: 'attending',
    registered_companions: [],
    new_companion_names: ['Noah Santos', 'Ava Santos'],
    contact_number: '+639171234567',
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.responses.length, 3);
  assert.deepEqual(result.data.responses.map((guest) => guest.attendance_status), ['attending', 'attending', 'attending']);
});

test('non-family invitations reject more than one additional companion', () => {
  const service = createService();
  const admin = { admin_password: 'a sufficiently long admin password' };
  const created = service.post({
    ...admin,
    action: 'admin_create_invitation',
    primary_guest_name: 'Mia Santos',
    guest_type: 'Friend',
    invitation_code: 'friend-mia',
    guest_names: ['Mia Santos'],
  });
  const result = service.post({
    action: 'submit_rsvp',
    invitation_id: created.data.invitation_id,
    invitation_code: 'friend-mia',
    attendance_status: 'attending',
    registered_companions: [],
    new_companion_names: ['Noah Santos', 'Ava Santos'],
    contact_number: '+639171234567',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'guest_not_allowed');
  assert.equal(service.sheets.get('INVITED_GUESTS').rows.length, 2);
});
