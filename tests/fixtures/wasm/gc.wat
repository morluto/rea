(module
  (type $line (array (mut i16)))
  (rec
    (type $shape (sub (struct (field $area f64) (field $next (ref null $square)))))
    (type $square (sub final $shape (struct (field $area f64) (field $next (ref null $square)) (field $tag i8))))
    (type $visit (func (param (ref null any) f64) (result (ref extern)))))
  (type $length (func (param i32) (result i32)))
  (import "" "name" (global (ref extern)))
  (import "env" "visit" (func $visit (type $visit)))
  (func (export "length") (type $length)
    local.get 0
    array.new_default $line
    array.len)
  (func (export "is-square") (param anyref) (result i32)
    local.get 0
    ref.test (ref $square))
  (func (export "own-type") (param (ref null $shape)) (result f64)
    local.get 0
    struct.get $shape $area)
  (table (export "refs") 1 3 (ref null struct))
  (export "visit" (func $visit)))
