import CoreGraphics
import Darwin
import Foundation

// This protocol intentionally has no field for a keycode, text or event payload.
private enum Message: String { case ready, down, up, cancel }
private enum Diagnostic: String {
    case invalid_args, input_monitoring_denied, tap_create_failed
    case tap_disabled_timeout, tap_disabled_user_input, permission_revoked
}

private func writeAll(_ fd: Int32, _ text: String, exitOnError: Bool) {
    let bytes = Array(text.utf8)
    bytes.withUnsafeBytes { buffer in
        var offset = 0
        while offset < buffer.count {
            let written = Darwin.write(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
            if written > 0 { offset += written }
            else if written < 0 && errno == EINTR { continue }
            else if exitOnError { _exit(0) } // Parent closed the pipe; do not leave an orphan tap.
            else { return }
        }
    }
}

private func emit(_ message: Message) {
    writeAll(STDOUT_FILENO, "{\"type\":\"\(message.rawValue)\"}\n", exitOnError: true)
}

private func diagnose(_ token: Diagnostic) {
    writeAll(STDERR_FILENO, "\(token.rawValue)\n", exitOnError: false)
}

private let leftOptionDeviceMask: UInt64 = 0x0000_0020   // NX_DEVICELALTKEYMASK
private let rightOptionDeviceMask: UInt64 = 0x0000_0040  // NX_DEVICERALTKEYMASK
private let otherModifierFlags: CGEventFlags = [.maskCommand, .maskControl, .maskShift]

private enum OptionModifier: String {
    case left, right, either

    var keys: Set<CGKeyCode> {
        switch self {
        case .left: return [58]
        case .right: return [61]
        case .either: return [58, 61]
        }
    }
}

private func selectedOptionDown(
    modifier: OptionModifier,
    flags: CGEventFlags,
    changedKey: CGKeyCode?,
    fallbackKeyState: (CGKeyCode) -> Bool
) -> Bool {
    let raw = flags.rawValue
    let alt = flags.contains(.maskAlternate)
    let leftDevice = (raw & leftOptionDeviceMask) != 0
    let rightDevice = (raw & rightOptionDeviceMask) != 0
    switch modifier {
    case .either:
        return alt || leftDevice || rightDevice
    case .left:
        if leftDevice || rightDevice { return leftDevice }
        return alt && (changedKey == 58 || (changedKey == nil && fallbackKeyState(58)))
    case .right:
        if leftDevice || rightDevice { return rightDevice }
        return alt && (changedKey == 61 || (changedKey == nil && fallbackKeyState(61)))
    }
}

private struct Configuration {
    let modifier: OptionModifier
    let keys: Set<CGKeyCode>
    let maxHold: TimeInterval

    init(modifier: OptionModifier, maxHold: TimeInterval) {
        self.modifier = modifier
        self.keys = modifier.keys
        self.maxHold = maxHold
    }

    init() {
        var modifierName = "either"
        var maxHoldMs = 60000
        let arguments = Array(CommandLine.arguments.dropFirst())
        guard arguments.count % 2 == 0 else { diagnose(.invalid_args); exit(64) }
        var seen = Set<String>()
        for index in stride(from: 0, to: arguments.count, by: 2) {
            let flag = arguments[index], value = arguments[index + 1]
            guard seen.insert(flag).inserted else { diagnose(.invalid_args); exit(64) }
            switch flag {
            case "--modifier": modifierName = value
            case "--max-hold-ms":
                guard let value = Int(value), (1000...600000).contains(value) else { diagnose(.invalid_args); exit(64) }
                maxHoldMs = value
            default: diagnose(.invalid_args); exit(64)
            }
        }
        guard let parsed = OptionModifier(rawValue: modifierName) else { diagnose(.invalid_args); exit(64) }
        modifier = parsed
        keys = parsed.keys
        maxHold = Double(maxHoldMs) / 1000
    }
}

private final class ModifierMonitor {
    let configuration: Configuration
    let parent = getppid()
    let emitMessage: (Message) -> Void
    let keyState: (CGKeyCode) -> Bool
    let uptime: () -> TimeInterval
    var tap: CFMachPort?
    var held = false
    var cancelled = false
    var heldSince: TimeInterval = 0

    init(
        _ configuration: Configuration,
        emitMessage: @escaping (Message) -> Void = emit,
        keyState: @escaping (CGKeyCode) -> Bool = { CGEventSource.keyState(.combinedSessionState, key: $0) },
        uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.configuration = configuration
        self.emitMessage = emitMessage
        self.keyState = keyState
        self.uptime = uptime
    }

    private func anotherKeyDown() -> Bool {
        // Reduce physical keyboard state to one boolean entirely inside Swift.
        // No other key identity is retained, logged, or sent through stdout.
        // Skip Caps Lock (57) so a toggled Caps Lock does not cancel every hold.
        (CGKeyCode(0)...CGKeyCode(127)).contains {
            !configuration.keys.contains($0) && $0 != 57 && keyState($0)
        }
    }

    func cancel() {
        if !cancelled { emitMessage(.cancel) }
        cancelled = true
    }

    func syncPhysical(flags: CGEventFlags, changedKey: CGKeyCode?, allowStart: Bool) {
        // Check the deadline before release clears held/heldSince: queued input
        // can arrive before a delayed timer and must still cancel a live latch.
        if held && !cancelled && uptime() - heldSince >= configuration.maxHold { cancel() }
        let selected = selectedOptionDown(
            modifier: configuration.modifier,
            flags: flags,
            changedKey: changedKey,
            fallbackKeyState: keyState
        )
        let chord = !flags.intersection(otherModifierFlags).isEmpty
        if !selected {
            if held { emitMessage(.up) }
            held = false
            cancelled = false
        } else if !held {
            held = true
            heldSince = uptime()
            cancelled = false
            // Polling never invents a down: a missed/secure-input press fails closed.
            if allowStart && !chord && !anotherKeyDown() { emitMessage(.down) }
            else { cancel() }
        } else if chord {
            cancel()
        }
    }

    func handleFlagsChanged(key: CGKeyCode, flags: CGEventFlags) {
        if configuration.keys.contains(key) {
            syncPhysical(flags: flags, changedKey: key, allowStart: true)
            return
        }
        syncPhysical(flags: flags, changedKey: nil, allowStart: false)
        if held { cancel() }
    }

    func receive(_ type: CGEventType, _ event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            diagnose(type == .tapDisabledByTimeout ? .tap_disabled_timeout : .tap_disabled_user_input)
            cancel()
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return
        }
        if type == .flagsChanged {
            guard let key = CGKeyCode(exactly: event.getIntegerValueField(.keyboardEventKeycode)) else { cancel(); return }
            handleFlagsChanged(key: key, flags: event.flags)
            return
        }
        guard type == .keyDown || type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown else { return }
        // Never read keycodes, text, or pointer coordinates from non-modifier events.
        syncPhysical(flags: event.flags, changedKey: nil, allowStart: false)
        if held { cancel() }
    }

    func poll() {
        guard getppid() == parent && parent > 1 else { exit(0) }
        guard CGPreflightListenEventAccess() else { diagnose(.permission_revoked); cancel(); exit(78) }
        let flags = CGEventSource.flagsState(.combinedSessionState)
        syncPhysical(flags: flags, changedKey: nil, allowStart: false)
        if held && !cancelled && (!flags.intersection(otherModifierFlags).isEmpty || anotherKeyDown()) { cancel() }
        if let tap, !CGEvent.tapIsEnabled(tap: tap) {
            cancel()
            CGEvent.tapEnable(tap: tap, enable: true)
        }
    }
}

// MARK: - Runtime
private let configuration = Configuration()
guard CGPreflightListenEventAccess() else { diagnose(.input_monitoring_denied); exit(78) }
signal(SIGPIPE, SIG_IGN)
private let monitor = ModifierMonitor(configuration)
let mask = [CGEventType.flagsChanged, .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]
    .reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
    options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, userInfo in
        if let userInfo { Unmanaged<ModifierMonitor>.fromOpaque(userInfo).takeUnretainedValue().receive(type, event) }
        return Unmanaged.passUnretained(event)
    }, userInfo: Unmanaged.passUnretained(monitor).toOpaque()),
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else { diagnose(.tap_create_failed); exit(78) }
monitor.tap = tap
CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
let timer = Timer(timeInterval: 0.1, repeats: true) { _ in monitor.poll() }
RunLoop.current.add(timer, forMode: .common)
FileHandle.standardInput.readabilityHandler = { input in
    if input.availableData.isEmpty { exit(0) }
}
emit(.ready)
monitor.syncPhysical(flags: CGEventSource.flagsState(.combinedSessionState), changedKey: nil, allowStart: false)
withExtendedLifetime(monitor) { CFRunLoopRun() }
