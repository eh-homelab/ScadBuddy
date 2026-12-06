package printgroups

// Roots maps each id that appears in upstreams, as a key or as a value, to the root of its
// family, as library/families.py family_roots does: a duplicate records its source as
// upstream, so copies of copies share one root; a deleted upstream still roots its copies
// by its id; a cycle (a hand edit can make one) has the smallest id of the cycle as its
// root, so every member of the cycle, and every chain that leads into it, resolves to it.
func Roots(upstreams map[string]string) map[string]string {
	roots := make(map[string]string, len(upstreams))
	visit := func(start string) {
		if _, done := roots[start]; done {
			return
		}
		var path []string
		seen := map[string]int{}
		node, root := start, ""
		for {
			if r, done := roots[node]; done {
				root = r
				break
			}
			if at, again := seen[node]; again {
				root = path[at]
				for _, member := range path[at:] {
					root = min(root, member)
				}
				break
			}
			seen[node] = len(path)
			path = append(path, node)
			parent, ok := upstreams[node]
			if !ok {
				root = node
				break
			}
			node = parent
		}
		for _, member := range path {
			roots[member] = root
		}
	}
	for id, up := range upstreams {
		visit(id)
		visit(up)
	}
	return roots
}

// RootOf is id's root in roots; an id that is in no family is its own root.
func RootOf(roots map[string]string, id string) string {
	if root, ok := roots[id]; ok {
		return root
	}
	return id
}
