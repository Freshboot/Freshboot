// Package control has the calls of the Android emulator that Freshboot uses,
// made from emulator.proto.
//
// The generators are protoc 37.1, protoc-gen-go 1.36.12 and protoc-gen-go-grpc
// 1.6.2.
package control

//go:generate protoc --go_out=. --go_opt=paths=source_relative --go-grpc_out=. --go-grpc_opt=paths=source_relative emulator.proto
