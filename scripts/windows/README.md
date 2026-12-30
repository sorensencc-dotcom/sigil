# Windows stack launcher (RETIRED)

> [!CAUTION]
> **On the live Windows host, NSSM services are the canonical supervisor.** The services are named `SigilStack_*`.
>
> - The `SigilStack_*` **scheduled tasks** are deprecated there. Do not enable, start, or reinstall them. They share names with the services and start a second copy of the stack, so two daemons per bot can deliver twice.
> - **Never run `sigil service stop` on that host.** It finds runners by command line and kills whatever owns a component's port, so it also kills the live NSSM stack.
> - `sigil service install`, `start`, `status` and `uninstall` act on scheduled tasks, not on the NSSM services.
>
> Manage the live stack from an elevated PowerShell:
>
> ```powershell
> Get-Service SigilStack_*                      # state
> Stop-Service SigilStack_relay -Force          # also stops rooms-web and the agents
> Get-Service SigilStack_* | Start-Service      # start everything again
> ```
>
> The services are registered on the host with NSSM; nothing in this repository installs them. The migration commands below apply only to hosts that have no NSSM services.

**This temporary stopgap has been retired.**

Cross-platform service management is now natively provided by the `sigil service` command suite and `.sigil/service.json` configuration, tracked and delivered in [#132](https://github.com/sorensencc-dotcom/sigil/issues/132).

For setup, service configuration, and Task Scheduler commands, refer to:
- [`docs/service-config.md`](../../docs/service-config.md)

### Migration commands

- **Install services**: `sigil service install`
- **Check health / status**: `sigil service status`
- **Start services**: `sigil service start`
- **Stop services**: `sigil service stop`
- **Uninstall services**: `sigil service uninstall`

The legacy scripts in this folder (`start-sigil-stack.ps1` and `register-sigil-task.ps1`) are preserved as thin deprecation wrappers delegating directly to `sigil service`.
