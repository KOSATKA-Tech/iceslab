# host_vars

A file `host_vars/<inventory hostname>.yml` holds facts that belong to exactly
one machine. Use it when a value must not become a group default: a node that
carries an extra port, a host with a different SSH allowlist, a one-off
override of a group variable.

Everything the fleet shares lives in `group_vars/`, and everything that
describes a host (address, role, engines) lives in the inventory. Reach for
`host_vars/` only when a value would otherwise be wrong for the rest of the
group.

The example in this directory is named `.example` on purpose: Ansible loads
`host_vars/<hostname>.yml` and `host_vars/<hostname>/`, so the example never
reaches a real host.
