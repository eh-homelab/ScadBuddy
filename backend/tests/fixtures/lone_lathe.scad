// A colour drawn by one rotate_extrude that touches the axis. OpenSCAD 2026.11.23
// could not export it as a 3MF (#952); 2026.12.07 can (tests/test_solids.py).
color("#E53935") rotate_extrude($fn = 24) polygon([[0, 0], [3, 0], [3, 10], [0, 10]]);
color("#1E88E5") translate([10, 0, 0]) cube(5);
