package fleet

// The saved connections of the remote desktops (#11898). Each fleet machine that the person may
// command is one from the start, at the machine's address; its row holds what the person changed. The
// others are hosts the person typed and kept. No row has a password.

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	connectionNameMax = 80
	// connectionsMax bounds the hosts one person keeps.
	connectionsMax = 200
	rdpPort        = 3389
	// desktopsMigration adds fleet_desktop_connections and fleet_machines.address.
	desktopsMigration = "20261226T0301Z_fleet_desktops"
)

var desktopsReady atomic.Bool

// desktopsMigrated is nil once the API has applied desktopsMigration.
func desktopsMigrated(ctx context.Context, q rowQuerier) error {
	ready, err := migrated(ctx, q, &desktopsReady, desktopsMigration)
	if err == nil && !ready {
		err = notMigrated()
	}
	return err
}

// connection is a saved connection. ID is nil for a machine that the person changed nothing of.
type connection struct {
	ID          *string    `json:"id"`
	MachineID   *string    `json:"machine_id"`
	Name        string     `json:"name"`
	Protocol    string     `json:"protocol"`
	Host        string     `json:"host"`
	Port        int64      `json:"port"`
	Username    string     `json:"username"`
	Domain      string     `json:"domain"`
	Certificate string     `json:"certificate"`
	Uses        int64      `json:"uses"`
	LastUsedAt  *crud.Time `json:"last_used_at"`
}

// connectionColumns answer a machine's own name and address where the row has none. They read
// fleet_desktop_connections c and its fleet_machines m.
const connectionColumns = `c.id::text, c.machine_id, COALESCE(NULLIF(c.name, ''), m.hostname),
	c.protocol, COALESCE(NULLIF(c.host, ''), NULLIF(m.address, ''), m.hostname), c.port, c.username, c.domain,
	c.certificate, c.uses, c.last_used_at`

func scanConnection(row pgx.CollectableRow) (connection, error) {
	var (
		c    connection
		used *time.Time
	)
	err := row.Scan(&c.ID, &c.MachineID, &c.Name, &c.Protocol, &c.Host, &c.Port, &c.Username, &c.Domain, &c.Certificate, &c.Uses, &used)
	c.LastUsedAt = crud.TimeOf(used)
	return c, err
}

// machineMine is whether person $1 may command fleet_machines m: their token registered it, or
// $2 (TmuxAnyPersonSetting) is on.
const machineMine = `($2 OR EXISTS (SELECT 1 FROM personal_access_tokens k WHERE k.id = m.token_id AND k.principal = $1))`

// connections are the person's, the last used first and then by name.
func (d *Desktops) connections(ctx context.Context, q querier, owner string) ([]connection, error) {
	anyone, err := SettingOn(ctx, d.Pool, TmuxAnyPersonSetting)
	if err != nil {
		return nil, err
	}
	rows, err := q.Query(ctx, `SELECT * FROM (
			SELECT `+connectionColumns+` FROM fleet_desktop_connections c LEFT JOIN fleet_machines m ON m.id = c.machine_id
				WHERE c.owner = $1 AND (c.machine_id IS NULL OR `+machineMine+`)
			UNION ALL
			SELECT NULL, m.id, m.hostname, 'rdp', COALESCE(NULLIF(m.address, ''), m.hostname), $3::int, '', '', '', 0, NULL
				FROM fleet_machines m WHERE `+machineMine+`
				AND NOT EXISTS (SELECT 1 FROM fleet_desktop_connections c WHERE c.owner = $1 AND c.machine_id = m.id)
		) AS a (id, machine_id, name, protocol, host, port, username, domain, certificate, uses, last_used_at)
		ORDER BY last_used_at DESC NULLS LAST, lower(name), machine_id, id`, owner, anyone, rdpPort)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, scanConnection)
	if out == nil {
		out = []connection{}
	}
	return out, err
}

// readConnection reads where a desktop is and who signs in there: {protocol, host, port, username?,
// domain?, certificate?}.
func readConnection(b *crud.Body) connection {
	c := connection{Protocol: b.Choice("protocol", "rdp", "vnc"), Host: strings.TrimSpace(b.Text("host", 1, 253)),
		Port: b.IntRange("port", 1, 65535), Username: b.TextOr("username", "", 0, 256), Domain: b.TextOr("domain", "", 0, 256),
		Certificate: b.TextOr("certificate", "", 0, 64)}
	if c.Host != "" {
		b.Pattern("host", c.Host, desktopHost)
	}
	b.Pattern("username", c.Username, desktopText)
	b.Pattern("domain", c.Domain, desktopText)
	b.Pattern("certificate", c.Certificate, desktopCertificate)
	return c
}

// readSave reads which connection to keep: the saved {id}, the machine {machine_id}, or a new one
// named {name}. A machine takes a {name} too.
func readSave(b *crud.Body) *connection {
	c := &connection{ID: b.OptUUID("id"), MachineID: b.OptText("machine_id", 1, 64, machinePattern), Name: strings.TrimSpace(b.TextOr("name", "", 0, connectionNameMax))}
	b.Pattern("name", c.Name, desktopText)
	if c.ID == nil && c.MachineID == nil && c.Name == "" {
		b.Fail([]string{"name"}, "a new connection has a name")
	}
	return c
}

func unknownConnection() error {
	return httpx.WithReason(http.StatusNotFound, "no saved connection of yours has that id", "unknown-connection")
}

// again makes a c with only a name the owner's connection that has that name for the same place, with its
// name as saved, so that a place typed again is no second connection.
func (d *Desktops) again(ctx context.Context, owner string, c *connection) error {
	if c.ID != nil || c.MachineID != nil {
		return nil
	}
	var id, name string
	err := d.Pool.QueryRow(ctx, `SELECT id::text, name FROM fleet_desktop_connections WHERE owner = $1 AND machine_id IS NULL
		AND lower(name) = lower($2) AND protocol = $3 AND lower(host) = lower($4) AND port = $5`,
		owner, c.Name, c.Protocol, c.Host, c.Port).Scan(&id, &name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err == nil {
		c.ID, c.Name = &id, name
	}
	return err
}

// maySave is nil when c can be kept: its id is the owner's, its machine is one the owner may command,
// or its name is free. The answer comes before the open, which a refusal would leave hanging.
func (d *Desktops) maySave(ctx context.Context, owner string, c *connection) error {
	if c.ID != nil {
		var machine *string
		var name string
		err := d.Pool.QueryRow(ctx, `SELECT machine_id, name FROM fleet_desktop_connections WHERE id = $2 AND owner = $1`, owner, *c.ID).Scan(&machine, &name)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknownConnection()
		}
		if err != nil {
			return err
		}
		c.MachineID = machine
		if c.Name == "" {
			c.Name = name
		}
	}
	if c.MachineID != nil {
		anyone, err := SettingOn(ctx, d.Pool, TmuxAnyPersonSetting)
		if err != nil {
			return err
		}
		var mine bool
		err = d.Pool.QueryRow(ctx, `SELECT `+machineMine+` FROM fleet_machines m WHERE m.id = $3`, owner, anyone, *c.MachineID).Scan(&mine)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && !mine {
			return unknownMachine()
		}
		return err
	}
	var taken bool
	if err := d.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_desktop_connections
		WHERE owner = $1 AND machine_id IS NULL AND lower(name) = lower($2) AND id IS DISTINCT FROM $3::uuid)`, owner, c.Name, c.ID).Scan(&taken); err != nil {
		return err
	}
	if taken {
		return connectionNamed()
	}
	return nil
}

func connectionNamed() error {
	return httpx.WithReason(http.StatusConflict, "another saved connection of yours has that name", "connection-name")
}

// knownCertificate is the certificate the owner's saved connections have for c's place, or "".
func (d *Desktops) knownCertificate(ctx context.Context, owner string, c connection) (string, error) {
	all, err := d.connections(ctx, d.Pool, owner)
	if err != nil {
		return "", err
	}
	for _, k := range all {
		if k.Certificate != "" && k.Protocol == c.Protocol && strings.EqualFold(k.Host, c.Host) && k.Port == c.Port {
			return k.Certificate, nil
		}
	}
	return "", nil
}

// used keeps c, which a desktop just opened with, and counts the use.
func (d *Desktops) used(ctx context.Context, owner string, c *connection) (connection, error) {
	return d.keep(ctx, owner, c, true)
}

// keep writes c: the row of its id, or of its machine, or a new one. A machine's own name and address
// are kept as such, so the connection follows the machine. use counts a use.
func (d *Desktops) keep(ctx context.Context, owner string, c *connection, use bool) (connection, error) {
	var out connection
	err := pgx.BeginFunc(ctx, d.Pool, func(tx pgx.Tx) error {
		// The lock orders one person's writes, so the count and the one row of a machine hold.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('fleet_desktop_connections ' || $1, 0))`, owner); err != nil {
			return err
		}
		name, host := c.Name, c.Host
		if c.MachineID != nil {
			var hostname, address string
			if err := tx.QueryRow(ctx, `SELECT hostname, address FROM fleet_machines WHERE id = $1`, *c.MachineID).Scan(&hostname, &address); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return unknownMachine()
				}
				return err
			}
			if name == hostname {
				name = ""
			}
			if host == address || address == "" && strings.EqualFold(host, hostname) {
				host = ""
			}
		} else if c.ID == nil {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM fleet_desktop_connections WHERE owner = $1 AND machine_id IS NULL`, owner).Scan(&n); err != nil {
				return err
			}
			if n >= connectionsMax {
				return httpx.WithReason(http.StatusConflict, "you have the most connections one person may keep: delete some first", "too-many-connections")
			}
		}
		rows, err := tx.Query(ctx, `WITH changed AS (
				UPDATE fleet_desktop_connections SET name = $4, protocol = $5, host = $6, port = $7, username = $8, domain = $9,
					certificate = CASE WHEN $11 OR (protocol, host, port) IS DISTINCT FROM ($5, $6, $7) THEN $10 ELSE certificate END,
					uses = uses + $11::boolean::int, last_used_at = CASE WHEN $11 THEN now() ELSE last_used_at END, updated_at = now()
				WHERE owner = $1 AND (id = $2::uuid OR ($2::uuid IS NULL AND machine_id = $3))
				RETURNING *
			), made AS (
				INSERT INTO fleet_desktop_connections (id, owner, machine_id, name, protocol, host, port, username, domain, certificate, uses, last_used_at)
				SELECT gen_random_uuid(), $1, $3, $4, $5, $6, $7, $8, $9, $10, $11::boolean::int, CASE WHEN $11 THEN now() END
				WHERE $2::uuid IS NULL AND NOT EXISTS (SELECT 1 FROM changed)
				RETURNING *
			), c AS (SELECT * FROM changed UNION ALL SELECT * FROM made)
			SELECT `+connectionColumns+` FROM c LEFT JOIN fleet_machines m ON m.id = c.machine_id`,
			owner, c.ID, c.MachineID, name, c.Protocol, host, c.Port, c.Username, c.Domain, c.Certificate, use)
		if err != nil {
			return err
		}
		out, err = pgx.CollectExactlyOneRow(rows, scanConnection)
		var pg *pgconn.PgError
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return unknownConnection()
		case errors.As(err, &pg) && pg.Code == "23505":
			return connectionNamed()
		case err != nil:
			return err
		}
		if use {
			// The open's own audit row has it.
			return nil
		}
		return auditShell(ctx, tx, owner, "fleet.desktop-connection-save", map[string]any{"connection_id": out.ID, "name": out.Name,
			"machine_id": out.MachineID, "protocol": out.Protocol, "host": out.Host, "port": out.Port, "username": out.Username}, nil)
	})
	if err != nil {
		return out, err
	}
	d.told(ctx, "saved", httpx.Field{Key: "connection_id", Value: out.ID}, httpx.Field{Key: "name", Value: out.Name})
	return out, nil
}

// readKept reads a connection to save: readConnection's fields but the certificate, with {name}, and
// {machine_id} on a create.
func readKept(r *http.Request, id *string) (*connection, error) {
	fields := []string{"protocol", "host", "port", "username", "domain", "name"}
	if id == nil {
		fields = append(fields, "machine_id")
	}
	b, err := crud.ReadBody(r, fields...)
	if err != nil {
		return nil, err
	}
	c := readConnection(b)
	c.ID, c.Name = id, strings.TrimSpace(b.Text("name", 1, connectionNameMax))
	b.Pattern("name", c.Name, desktopText)
	if c.Name == "" {
		b.Fail([]string{"name"}, "a connection has a name")
	}
	if id == nil {
		c.MachineID = b.OptText("machine_id", 1, 64, machinePattern)
	}
	return &c, b.Err()
}

// create keeps a connection, or what the person changes of a machine's.
func (d *Desktops) create(r *http.Request) (any, error) { return d.write(r, nil) }

func (d *Desktops) update(r *http.Request) (any, error) {
	id, err := (crud.Params{"connection_id": r.PathValue("connection_id")}).UUID("connection_id")
	if err != nil {
		return nil, unknownConnection()
	}
	return d.write(r, &id)
}

func (d *Desktops) write(r *http.Request, id *string) (any, error) {
	ctx := r.Context()
	owner, err := person(ctx)
	if err != nil {
		return nil, err
	}
	c, err := readKept(r, id)
	if err != nil {
		return nil, err
	}
	if err := desktopsMigrated(ctx, d.Pool); err != nil {
		return nil, err
	}
	if err := d.maySave(ctx, owner, c); err != nil {
		return nil, err
	}
	return d.keep(ctx, owner, c, false)
}

// remove deletes a saved connection. A machine's goes back to the machine's own.
func (d *Desktops) remove(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, err := person(ctx)
	if err != nil {
		return nil, err
	}
	id, err := (crud.Params{"connection_id": r.PathValue("connection_id")}).UUID("connection_id")
	if err != nil {
		return nil, unknownConnection()
	}
	if err := desktopsMigrated(ctx, d.Pool); err != nil {
		return nil, err
	}
	var name string
	err = pgx.BeginFunc(ctx, d.Pool, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `DELETE FROM fleet_desktop_connections c WHERE id = $2 AND owner = $1
			RETURNING COALESCE(NULLIF(name, ''), (SELECT hostname FROM fleet_machines m WHERE m.id = c.machine_id))`, owner, id).Scan(&name)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknownConnection()
		}
		if err != nil {
			return err
		}
		return auditShell(ctx, tx, owner, "fleet.desktop-connection-delete", map[string]any{"connection_id": id, "name": name}, nil)
	})
	if err != nil {
		return nil, err
	}
	d.told(ctx, "deleted", httpx.Field{Key: "connection_id", Value: id}, httpx.Field{Key: "name", Value: name})
	return map[string]any{"deleted": id}, nil
}
