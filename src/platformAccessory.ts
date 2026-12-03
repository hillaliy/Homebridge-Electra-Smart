import { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import type { Client } from '@yosnightfly/electra-smart-js-client';
import { ElectraSmartPlatform } from './platform.js';

type ElectraHvacMode = 'COOL' | 'HEAT' | 'AUTO';
type ElectraCustomMode = 'DRY' | 'FAN';
type ElectraCommandMode = ElectraHvacMode | ElectraCustomMode | 'STBY';

const HOMEKIT_MIN_TARGET_TEMPERATURE = 16;
const HOMEKIT_MAX_TARGET_TEMPERATURE = 30;
const DEFAULT_TARGET_TEMPERATURE = 24;
const HOMEKIT_MIN_CURRENT_TEMPERATURE = -270;
const HOMEKIT_MAX_CURRENT_TEMPERATURE = 100;
const DEFAULT_CURRENT_TEMPERATURE = 22;
const POST_COMMAND_POLL_DELAYS_MS = [2000, 10000];
// After HomeKit changes a value, trust the requested value over telemetry for
// this long, since the cloud can still report the previous value for a while.
const REQUESTED_STATE_GRACE_MS = 15000;
// HomeKit may set both thresholds at once (Auto mode); merge them into one command.
const TEMPERATURE_DEBOUNCE_MS = 500;

type FanSpeed = 'AUTO' | 'LOW' | 'MED' | 'HIGH';
const FAN_SPEED_TO_HOMEKIT: Record<FanSpeed, number> = {
  AUTO: 0,
  LOW: 25,
  MED: 50,
  HIGH: 100,
};

interface ElectraStatus {
  oper?: {
    AC_MODE?: string;
    // Present on some units (e.g. wall-mounted): power is switched with this
    // flag, and AC_MODE keeps the last mode while the unit is off.
    TURN_ON_OFF?: string;
    AC_STSRC?: string;
    SPT?: string;
    FANSPD?: string;
    CLEAR_FILT?: string;
  };
  diag?: {
    I_RAT?: string | number;
    I_ON_OFF_STAT?: string;
    MAIN_PWR_STATUS?: string;
    O_SYS_PWR?: string;
  };
}

export class ElectraPlatformAccessory {
  private service: Service;
  private dryService?: Service;
  private fanModeService?: Service;
  // Cache to store the last status and avoid "Slow to respond" warnings
  private lastStatus: ElectraStatus | null = null;
  private requestedActiveState: boolean | null = null;
  private requestedActiveStateAt = 0;
  private requestedTargetMode: ElectraHvacMode | null = null;
  private requestedTargetModeAt = 0;
  private requestedTemperature: number | null = null;
  private requestedTemperatureAt = 0;
  private requestedFanSpeed: FanSpeed | null = null;
  private requestedFanSpeedAt = 0;
  private pendingThresholds: { cool?: number; heat?: number } = {};
  private pendingTemperatureCommand: Promise<void> | null = null;
  // Track the last telemetry error to avoid spamming logs
  private lastTelemetryErrorMessage?: string;
  private lastTelemetryErrorCount = 0;

  constructor(
    private readonly platform: ElectraSmartPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    const options = this.platform.config.options ?? {};
    const persisted = this.accessory.context.lastTargetMode;
    if (
      persisted === 'COOL' ||
      persisted === 'HEAT' ||
      persisted === 'AUTO'
    ) {
      this.requestedTargetMode = persisted;
    }
    // Accessory Information
    this.accessory
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(
        this.platform.Characteristic.Manufacturer,
        accessory.context.device.providerName || 'Electra',
      )
      .setCharacteristic(
        this.platform.Characteristic.Model,
        accessory.context.device.manufactor || 'Smart AC',
      )
      .setCharacteristic(
        this.platform.Characteristic.SerialNumber,
        accessory.context.device.sn as string,
      )
      .setCharacteristic(
        this.platform.Characteristic.FirmwareRevision,
        this.accessory.context.device.fmVersion || '1.0.0',
      );

    // 1. Main AC Service
    this.service =
      this.accessory.getService(this.platform.Service.HeaterCooler) ||
      this.accessory.addService(this.platform.Service.HeaterCooler);

    // 2. DRY MODE Switch
    if (!options.hideDryMode) {
      this.dryService =
        this.accessory.getService('Dry Mode') ||
        this.accessory.addService(
          this.platform.Service.Switch,
          'Dry Mode',
          'dry-mode-switch',
        );
      this.dryService.setCharacteristic(
        this.platform.Characteristic.Name,
        'Dry Mode',
      );
      this.dryService
        .getCharacteristic(this.platform.Characteristic.On)
        .onSet(async value =>
          value ? await this.setCustomMode('DRY') : await this.setActive(0),
        );
    } else {
      const existingDry = this.accessory.getService('Dry Mode');
      if (existingDry) {
        this.accessory.removeService(existingDry);
      }
    }

    // 3. FAN MODE Switch
    if (!options.hideFanMode) {
      this.fanModeService =
        this.accessory.getService('Fan Mode') ||
        this.accessory.addService(
          this.platform.Service.Switch,
          'Fan Mode',
          'fan-mode-switch',
        );
      this.fanModeService.setCharacteristic(
        this.platform.Characteristic.Name,
        'Fan Mode',
      );
      this.fanModeService
        .getCharacteristic(this.platform.Characteristic.On)
        .onSet(async value =>
          value ? await this.setCustomMode('FAN') : await this.setActive(0),
        );
    } else {
      const existingFan = this.accessory.getService('Fan Mode');
      if (existingFan) {
        this.accessory.removeService(existingFan);
      }
    }

    // Link Services to Main Service
    if (this.dryService) {
      this.service.addLinkedService(this.dryService);
    }
    if (this.fanModeService) {
      this.service.addLinkedService(this.fanModeService);
    }

    // Characteristic Bindings (Using Cache for all GETs)

    // Active State
    this.service
      .getCharacteristic(this.platform.Characteristic.Active)
      .onSet(this.setActive.bind(this))
      .onGet(() => this.getActiveState());

    // Current Mode (Cooling/Heating/Idle)
    this.service
      .getCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState)
      .onGet(this.getCurrentState.bind(this));

    // Current Temperature (Room)
    this.service
      .getCharacteristic(this.platform.Characteristic.CurrentTemperature)
      .onGet(() => this.getCurrentTemperature());

    // Target Mode (Auto/Cool/Heat)
    this.service
      .getCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState)
      .onSet(this.setTargetState.bind(this))
      .onGet(this.getTargetState.bind(this));

    // Cooling Temp Setpoint
    this.service
      .getCharacteristic(
        this.platform.Characteristic.CoolingThresholdTemperature,
      )
      .updateValue(DEFAULT_TARGET_TEMPERATURE)
      .setProps({
        minStep: 1,
        minValue: HOMEKIT_MIN_TARGET_TEMPERATURE,
        maxValue: HOMEKIT_MAX_TARGET_TEMPERATURE,
      })
      .onSet(value => this.setThresholdTemperature('cool', value))
      .onGet(() => {
        return this.getHomeKitTargetTemperature();
      });

    // Heating Temp Setpoint
    this.service
      .getCharacteristic(
        this.platform.Characteristic.HeatingThresholdTemperature,
      )
      .updateValue(DEFAULT_TARGET_TEMPERATURE)
      .setProps({
        minStep: 1,
        minValue: HOMEKIT_MIN_TARGET_TEMPERATURE,
        maxValue: HOMEKIT_MAX_TARGET_TEMPERATURE,
      })
      .onSet(value => this.setThresholdTemperature('heat', value))
      .onGet(() => {
        return this.getHomeKitTargetTemperature();
      });

    // Fan Speed
    this.service
      .getCharacteristic(this.platform.Characteristic.RotationSpeed)
      .setProps({ minStep: 25, minValue: 0, maxValue: 100 })
      .onSet(this.setRotationSpeed.bind(this))
      .onGet(this.getRotationSpeed.bind(this));

    // Filter Indication
    this.service
      .getCharacteristic(this.platform.Characteristic.FilterChangeIndication)
      .onGet(() => (this.lastStatus?.oper?.CLEAR_FILT === 'ON' ? 1 : 0));

    this.service
      .getCharacteristic(this.platform.Characteristic.FilterLifeLevel)
      .onGet(() => (this.lastStatus?.oper?.CLEAR_FILT === 'ON' ? 0 : 100));

    this.service
      .getCharacteristic(this.platform.Characteristic.ResetFilterIndication)
      .onSet(async value => {
        if (value === 1) {
          this.platform.log.info('Resetting filter status for AC...');
          await this.runCommand('reset filter', client =>
            client.sendCommand(this.accessory.context.device.id, {
              CLEAR_FILT: 'OFF',
            }),
          );
          this.schedulePostCommandPolls('reset filter');
        }
      });

    // Start Polling
    const pollInterval = ((options.pollInterval as number) || 60) * 1000;
    setInterval(() => this.pollDeviceStatus(), pollInterval);

    // Initial fetch to fill the cache
    this.pollDeviceStatus();
  }

  // HELPER: Fetch from Cloud
  private async getDeviceStatusFromCloud() {
    try {
      const telemetry = await this.platform.client?.getTelemetry(
        this.accessory.context.device.id,
      );
      return { oper: telemetry?.OPER, diag: telemetry?.DIAG_L2 };
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      // Check if it's a SID expiration error (status code 1)
      if (errorMessage.includes('Invalid status code returned from API (1)')) {
        this.platform.debugLog(
          `[${this.accessory.displayName}] Session expired, reinitializing client...`,
        );
        // Reinitialize the client to get a fresh SID
        await this.platform.initializeElectraSmartClient();
        // Don't log the error again since it was a session expiration issue
        return null;
      }

      // Dedupe and shorten error logging to avoid spamming logs with full objects
      if (this.lastTelemetryErrorMessage === errorMessage) {
        this.lastTelemetryErrorCount += 1;
        // Log only every 10 occurrences to keep logs readable
        if (this.lastTelemetryErrorCount % 10 === 1) {
          this.platform.log.warn(
            `[${this.accessory.displayName}] Telemetry fetch failed: ${errorMessage} (repeated ${this.lastTelemetryErrorCount} times)`,
          );
        } else {
          this.platform.debugLog(
            `[${this.accessory.displayName}] Telemetry fetch failed (suppressed): ${errorMessage}`,
          );
        }
      } else {
        this.lastTelemetryErrorMessage = errorMessage;
        this.lastTelemetryErrorCount = 1;
        this.platform.log.warn(
          `[${this.accessory.displayName}] Failed to fetch telemetry: ${errorMessage}`,
        );
      }

      return null;
    }
  }

  // Logic Helpers (Using lastStatus cache)
  /** True for units that switch power with TURN_ON_OFF instead of AC_MODE=STBY. */
  private hasOnOffFlag(): boolean {
    return this.lastStatus?.oper?.TURN_ON_OFF !== undefined;
  }

  private getModeActiveState(): CharacteristicValue | null {
    if (this.hasOnOffFlag()) {
      return this.lastStatus?.oper?.TURN_ON_OFF === 'OFF' ? 0 : 1;
    }

    const mode = this.lastStatus?.oper?.AC_MODE;
    if (!mode) {
      return null;
    }
    if (mode === 'STBY') {
      return 0;
    }

    return 1;
  }

  private isFresh(requestedAt: number): boolean {
    return Date.now() - requestedAt < REQUESTED_STATE_GRACE_MS;
  }

  private getActiveState(): CharacteristicValue {
    // Right after a HomeKit power command, show what was asked for instead of
    // stale telemetry, so the switch does not flick back.
    if (
      this.requestedActiveState !== null &&
      this.isFresh(this.requestedActiveStateAt)
    ) {
      return this.requestedActiveState ? 1 : 0;
    }
    return this.getModeActiveState() ?? 0;
  }

  /**
   * The mode the AC is in now: a fresh HomeKit request, else telemetry.
   * Null when off or in a mode HomeKit cannot show (DRY, FAN).
   */
  private getEffectiveTargetMode(): ElectraHvacMode | null {
    if (this.requestedTargetMode && this.isFresh(this.requestedTargetModeAt)) {
      return this.requestedTargetMode;
    }
    return this.targetModeFromOper(this.lastStatus?.oper?.AC_MODE);
  }

  private getCurrentState(): CharacteristicValue {
    const State = this.platform.Characteristic.CurrentHeaterCoolerState;
    if (this.getActiveState() === 0) {
      return State.IDLE;
    }

    const mode = this.getEffectiveTargetMode();
    if (!mode) {
      return State.IDLE;
    }

    const current = this.readCurrentTemperature();
    if (current === null) {
      // No room reading: fall back to the mode alone.
      return mode === 'COOL'
        ? State.COOLING
        : mode === 'HEAT'
          ? State.HEATING
          : State.IDLE;
    }

    // Electra does not report compressor activity, so compare the room
    // temperature with the setpoint: once it is reached, the AC is idle.
    const target = this.getHomeKitTargetTemperature();
    if ((mode === 'COOL' || mode === 'AUTO') && current > target) {
      return State.COOLING;
    }
    if ((mode === 'HEAT' || mode === 'AUTO') && current < target) {
      return State.HEATING;
    }
    return State.IDLE;
  }

  private getTargetState(): CharacteristicValue {
    // The device's real mode wins (it may have been changed from the remote or
    // the Electra app), except right after a HomeKit request while telemetry lags.
    const preferred = this.getEffectiveTargetMode() ?? this.requestedTargetMode;
    return this.targetStateCharacteristicForMode(preferred ?? 'AUTO');
  }

  private targetModeFromOper(
    acMode?: string,
  ): ElectraHvacMode | null {
    if (acMode === 'COOL' || acMode === 'HEAT' || acMode === 'AUTO') {
      return acMode;
    }
    return null;
  }

  private targetStateCharacteristicForMode(
    mode: ElectraHvacMode,
  ): CharacteristicValue {
    const Target = this.platform.Characteristic.TargetHeaterCoolerState;
    if (mode === 'COOL') {
      return Target.COOL;
    }
    if (mode === 'HEAT') {
      return Target.HEAT;
    }
    return Target.AUTO;
  }

  private targetModeFromCharacteristicValue(
    value: CharacteristicValue,
  ): ElectraHvacMode | null {
    const Target = this.platform.Characteristic.TargetHeaterCoolerState;
    const modes: Record<number, ElectraHvacMode> = {
      [Target.COOL]: 'COOL',
      [Target.HEAT]: 'HEAT',
      [Target.AUTO]: 'AUTO',
    };
    return modes[value as number] ?? null;
  }

  /** Mode to use when powering on; HomeKit may set Active before TargetHeaterCoolerState. */
  private resolvePowerOnMode(): ElectraHvacMode {
    if (this.requestedTargetMode) {
      return this.requestedTargetMode;
    }

    const targetCharacteristic = this.service.getCharacteristic(
      this.platform.Characteristic.TargetHeaterCoolerState,
    );
    const fromCharacteristic = this.targetModeFromCharacteristicValue(
      targetCharacteristic.value as CharacteristicValue,
    );
    if (fromCharacteristic) {
      return fromCharacteristic;
    }

    const fromLastStatus = this.targetModeFromOper(
      this.lastStatus?.oper?.AC_MODE,
    );
    if (fromLastStatus) {
      return fromLastStatus;
    }

    return 'AUTO';
  }

  private persistTargetMode(mode: ElectraHvacMode) {
    if (this.accessory.context.lastTargetMode === mode) {
      return;
    }
    this.accessory.context.lastTargetMode = mode;
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }

  private telemetrySummary() {
    return (
      `AC_MODE=${this.lastStatus?.oper?.AC_MODE ?? 'unknown'}, ` +
      `TURN_ON_OFF=${this.lastStatus?.oper?.TURN_ON_OFF ?? 'n/a'}, ` +
      `AC_STSRC=${this.lastStatus?.oper?.AC_STSRC ?? 'unknown'}, ` +
      `I_ON_OFF_STAT=${this.lastStatus?.diag?.I_ON_OFF_STAT ?? 'unknown'}, ` +
      `SPT=${this.lastStatus?.oper?.SPT ?? 'unknown'}, ` +
      `I_RAT=${this.lastStatus?.diag?.I_RAT ?? 'unknown'}`
    );
  }

  private schedulePostCommandPolls(commandLabel: string) {
    for (const delay of POST_COMMAND_POLL_DELAYS_MS) {
      setTimeout(() => {
        this.platform.debugLog(
          `[${this.accessory.displayName}] Polling after ${commandLabel} (${delay}ms)`,
        );
        this.pollDeviceStatus();
      }, delay);
    }
  }

  /**
   * Runs a cloud command. On failure, logs it and throws a HAP error so the
   * Home app shows "No Response" instead of pretending the change worked.
   */
  private async runCommand(
    action: string,
    command: (client: Client) => Promise<unknown>,
  ): Promise<void> {
    const hap = this.platform.api.hap;
    const client = this.platform.client;
    if (!client) {
      this.platform.log.error(
        `[${this.accessory.displayName}] Cannot ${action}: Electra client is not connected`,
      );
      throw new hap.HapStatusError(
        hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    try {
      await command(client);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.platform.log.error(
        `[${this.accessory.displayName}] Failed to ${action}: ${message}`,
      );
      throw new hap.HapStatusError(
        hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  private async setMode(mode: ElectraCommandMode, reason: string) {
    this.platform.debugLog(
      `[${this.accessory.displayName}] Sending setMode(${mode}) for ${reason}; last telemetry before command: ${this.telemetrySummary()}`,
    );

    // The client switches TURN_ON_OFF instead of AC_MODE on units that use it.
    await this.runCommand(`set mode ${mode}`, client =>
      client.setMode(this.accessory.context.device.id, mode),
    );

    this.platform.debugLog(
      `[${this.accessory.displayName}] setMode(${mode}) completed without API error`,
    );

    this.schedulePostCommandPolls(`setMode(${mode})`);
  }

  private getRotationSpeed(): CharacteristicValue {
    if (this.requestedFanSpeed && this.isFresh(this.requestedFanSpeedAt)) {
      return FAN_SPEED_TO_HOMEKIT[this.requestedFanSpeed];
    }
    const speed = this.lastStatus?.oper?.FANSPD as FanSpeed | undefined;
    return (speed && FAN_SPEED_TO_HOMEKIT[speed]) ?? 0;
  }

  /** Room temperature from telemetry, or null when there is no valid reading. */
  private readCurrentTemperature(): number | null {
    const rawTemperature = Number(this.lastStatus?.diag?.I_RAT);
    if (!Number.isFinite(rawTemperature)) {
      return null;
    }

    const temperature =
      rawTemperature > HOMEKIT_MAX_CURRENT_TEMPERATURE
        ? rawTemperature / 10
        : rawTemperature;

    return temperature >= HOMEKIT_MIN_CURRENT_TEMPERATURE &&
      temperature <= HOMEKIT_MAX_CURRENT_TEMPERATURE
      ? temperature
      : null;
  }

  private getCurrentTemperature(): number {
    return this.readCurrentTemperature() ?? DEFAULT_CURRENT_TEMPERATURE;
  }

  private getHomeKitTargetTemperature(): number {
    if (
      this.requestedTemperature !== null &&
      this.isFresh(this.requestedTemperatureAt)
    ) {
      return this.requestedTemperature;
    }

    const targetTemperature = parseInt(
      this.lastStatus?.oper?.SPT ?? DEFAULT_TARGET_TEMPERATURE.toString(),
      10,
    );

    if (Number.isNaN(targetTemperature)) {
      return DEFAULT_TARGET_TEMPERATURE;
    }

    return this.clampTargetTemperature(targetTemperature);
  }

  private clampTargetTemperature(targetTemperature: number): number {
    return Math.min(
      HOMEKIT_MAX_TARGET_TEMPERATURE,
      Math.max(HOMEKIT_MIN_TARGET_TEMPERATURE, targetTemperature),
    );
  }

  // SET Handlers
  async setActive(value: CharacteristicValue) {
    const active = value === 1;
    this.requestedActiveState = active;
    this.requestedActiveStateAt = Date.now();

    try {
      if (active) {
        const mode = this.resolvePowerOnMode();

        this.platform.debugLog(
          `[${this.accessory.displayName}] Turning ON AC using requested mode: ${mode}`,
        );

        await this.setMode(mode, 'HomeKit Active=1');

        this.platform.log.info(
          `[${this.accessory.displayName}] AC Active set to: ${mode}`,
        );
      } else {
        await this.setMode('STBY', 'HomeKit Active=0');

        this.platform.log.info(
          `[${this.accessory.displayName}] AC Active set to: STBY`,
        );
      }
    } catch (error) {
      // The command failed: go back to showing what telemetry reports.
      this.requestedActiveState = null;
      this.requestedActiveStateAt = 0;
      throw error;
    }
  }

  /**
   * HomeKit sets the cooling and/or heating threshold, but Electra has a
   * single setpoint. Collect the thresholds set within a short window and send
   * one temperature command for all of them.
   */
  private setThresholdTemperature(
    kind: 'cool' | 'heat',
    value: CharacteristicValue,
  ): Promise<void> {
    this.pendingThresholds[kind] = this.clampTargetTemperature(value as number);

    if (!this.pendingTemperatureCommand) {
      this.pendingTemperatureCommand = new Promise<void>(resolve =>
        setTimeout(resolve, TEMPERATURE_DEBOUNCE_MS),
      ).then(() => {
        const thresholds = this.pendingThresholds;
        this.pendingThresholds = {};
        this.pendingTemperatureCommand = null;
        return this.setTargetTemperature(
          this.resolveSetpoint(thresholds),
        );
      });
    }

    return this.pendingTemperatureCommand;
  }

  private resolveSetpoint({ cool, heat }: { cool?: number; heat?: number }) {
    const mode = this.getEffectiveTargetMode();
    if (mode === 'COOL' && cool !== undefined) {
      return cool;
    }
    if (mode === 'HEAT' && heat !== undefined) {
      return heat;
    }
    if (cool !== undefined && heat !== undefined) {
      // Both ends of an Auto range: aim for the middle.
      return this.clampTargetTemperature(Math.round((cool + heat) / 2));
    }
    return cool ?? heat ?? this.getHomeKitTargetTemperature();
  }

  async setTargetTemperature(targetTemperature: number) {
    this.requestedTemperature = targetTemperature;
    this.requestedTemperatureAt = Date.now();

    try {
      await this.runCommand(`set temperature ${targetTemperature}`, client =>
        client.setTemperature(
          this.accessory.context.device.id,
          targetTemperature,
        ),
      );
    } catch (error) {
      this.requestedTemperature = null;
      this.requestedTemperatureAt = 0;
      throw error;
    }

    this.platform.log.info(
      `[${this.accessory.displayName}] Target temperature set to: ${targetTemperature}`,
    );

    // Electra has one setpoint: show it on both thresholds.
    this.service.updateCharacteristic(
      this.platform.Characteristic.CoolingThresholdTemperature,
      targetTemperature,
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.HeatingThresholdTemperature,
      targetTemperature,
    );
    this.schedulePostCommandPolls(`setTemperature(${targetTemperature})`);
  }

  async setTargetState(value: CharacteristicValue) {
    const mode = this.targetModeFromCharacteristicValue(value) ?? 'AUTO';
    const previousMode = this.requestedTargetMode;

    this.requestedTargetMode = mode;
    this.requestedTargetModeAt = Date.now();
    this.persistTargetMode(mode);

    this.platform.debugLog(
      `[${this.accessory.displayName}] HomeKit requested target mode: ${mode}`,
    );

    const activeRequested =
      this.requestedActiveState ??
      ((this.service.getCharacteristic(this.platform.Characteristic.Active)
        .value as number) === 1);

    // When HomeKit sets Active before TargetHeaterCoolerState, setActive may have
    // already powered on with AUTO; apply the correct mode once target is known.
    // Do not send a mode while HomeKit has just requested Active=0. The telemetry
    // cache can still report the old mode until the next poll and would otherwise
    // immediately undo the standby command.
    if (activeRequested) {
      try {
        await this.setMode(mode, 'HomeKit TargetHeaterCoolerState');
      } catch (error) {
        // The AC did not change mode: forget the request.
        this.requestedTargetMode = previousMode;
        this.requestedTargetModeAt = 0;
        if (previousMode) {
          this.persistTargetMode(previousMode);
        }
        throw error;
      }
      this.platform.log.info(
        `[${this.accessory.displayName}] Target state set to: ${mode}`,
      );
    }
  }

  async setRotationSpeed(value: CharacteristicValue) {
    const speed = value as number;
    const electraSpeed: FanSpeed =
      speed > 75 ? 'HIGH' : speed > 45 ? 'MED' : speed > 10 ? 'LOW' : 'AUTO';
    this.requestedFanSpeed = electraSpeed;
    this.requestedFanSpeedAt = Date.now();

    try {
      await this.runCommand(`set fan speed ${electraSpeed}`, client =>
        client.setFanSpeed(this.accessory.context.device.id, electraSpeed),
      );
    } catch (error) {
      this.requestedFanSpeed = null;
      this.requestedFanSpeedAt = 0;
      throw error;
    }

    this.platform.log.info(
      `[${this.accessory.displayName}] Fan speed set to: ${electraSpeed}`,
    );
    this.schedulePostCommandPolls(`setFanSpeed(${electraSpeed})`);
  }

  async setCustomMode(mode: ElectraCustomMode) {
    await this.setMode(mode, 'custom mode switch');
    this.platform.log.info(
      `[${this.accessory.displayName}] Custom mode set to: ${mode}`,
    );
  }

  // POLLING: Update status and Push to HomeKit
  async pollDeviceStatus() {
    const status = await this.getDeviceStatusFromCloud();
    if (!status) {
      return;
    }

    this.lastStatus = status;
    if (!this.isFresh(this.requestedActiveStateAt)) {
      this.requestedActiveState = null;
    }
    this.logStatusSnapshot(status);

    // Keep the remembered mode in sync with changes made outside HomeKit, so
    // powering on from HomeKit resumes the mode the AC actually last used.
    const deviceMode = this.targetModeFromOper(status.oper?.AC_MODE);
    if (deviceMode && !this.isFresh(this.requestedTargetModeAt)) {
      this.requestedTargetMode = deviceMode;
      this.persistTargetMode(deviceMode);
    }

    // Push updates to Homebridge immediately
    this.service.updateCharacteristic(
      this.platform.Characteristic.Active,
      this.getActiveState(),
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.CurrentTemperature,
      this.getCurrentTemperature(),
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.CurrentHeaterCoolerState,
      this.getCurrentState(),
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.TargetHeaterCoolerState,
      this.getTargetState(),
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.RotationSpeed,
      this.getRotationSpeed(),
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.FilterChangeIndication,
      status.oper?.CLEAR_FILT === 'ON' ? 1 : 0,
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.CoolingThresholdTemperature,
      this.getHomeKitTargetTemperature(),
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.HeatingThresholdTemperature,
      this.getHomeKitTargetTemperature(),
    );

    const isOn = this.getModeActiveState() === 1;
    this.dryService?.updateCharacteristic(
      this.platform.Characteristic.On,
      isOn && status.oper?.AC_MODE === 'DRY',
    );
    this.fanModeService?.updateCharacteristic(
      this.platform.Characteristic.On,
      isOn && status.oper?.AC_MODE === 'FAN',
    );
  }

  private logStatusSnapshot(status: ElectraStatus) {
    this.platform.debugLog(
      `[${this.accessory.displayName}] Telemetry snapshot: ` +
        `AC_MODE=${status.oper?.AC_MODE ?? 'unknown'}, ` +
        `TURN_ON_OFF=${status.oper?.TURN_ON_OFF ?? 'n/a'}, ` +
        `AC_STSRC=${status.oper?.AC_STSRC ?? 'unknown'}, ` +
        `I_ON_OFF_STAT=${status.diag?.I_ON_OFF_STAT ?? 'unknown'}, ` +
        `MAIN_PWR_STATUS=${status.diag?.MAIN_PWR_STATUS ?? 'unknown'}, ` +
        `O_SYS_PWR=${status.diag?.O_SYS_PWR ?? 'unknown'}, ` +
        `SPT=${status.oper?.SPT ?? 'unknown'}, ` +
        `I_RAT=${status.diag?.I_RAT ?? 'unknown'}`,
    );
  }
}
