package desktop

import (
	"bytes"
	"crypto/aes"
	"crypto/md5"
	"encoding/binary"
	"io"
	"math/big"
	"net"
	"testing"
	"time"
)

func TestMacDesktopAccountProof(t *testing.T) {
	const username = "hitchlet"
	const password = "factory-remote-pass"
	for _, tc := range []struct {
		name   string
		status uint32
	}{{"accepted", 0}, {"denied", 1}} {
		t.Run(tc.name, func(t *testing.T) {
			client, server := net.Pipe()
			defer client.Close()
			defer server.Close()
			deadline := time.Now().Add(time.Second)
			_ = client.SetDeadline(deadline)
			_ = server.SetDeadline(deadline)
			result := make(chan error, 1)
			go func() {
				result <- authenticateMacDesktop(client, username, password)
			}()
			prime := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 521), big.NewInt(1))
			private := big.NewInt(87)
			public := new(big.Int).Exp(big.NewInt(2), private, prime)
			const size = 66
			parameters := make([]byte, 4+2*size)
			binary.BigEndian.PutUint16(parameters[:2], 2)
			binary.BigEndian.PutUint16(parameters[2:4], size)
			prime.FillBytes(parameters[4 : 4+size])
			public.FillBytes(parameters[4+size:])
			if _, err := server.Write(parameters); err != nil {
				t.Fatal(err)
			}
			packet := make([]byte, 128+size)
			if _, err := io.ReadFull(server, packet); err != nil {
				t.Fatal(err)
			}
			clientPublic := new(big.Int).SetBytes(packet[128:])
			shared := new(big.Int).Exp(clientPublic, private, prime).FillBytes(make([]byte, size))
			digest := md5.Sum(shared)
			cipher, err := aes.NewCipher(digest[:])
			if err != nil {
				t.Fatal(err)
			}
			for offset := 0; offset < 128; offset += aes.BlockSize {
				block := packet[offset : offset+aes.BlockSize]
				cipher.Decrypt(block, block)
			}
			user, _, _ := bytes.Cut(packet[:64], []byte{0})
			pass, _, _ := bytes.Cut(packet[64:128], []byte{0})
			if string(user) != username || string(pass) != password {
				t.Fatal("unexpected ARD account proof")
			}
			var status [4]byte
			binary.BigEndian.PutUint32(status[:], tc.status)
			if _, err := server.Write(status[:]); err != nil {
				t.Fatal(err)
			}
			if err := <-result; (tc.status == 0) != (err == nil) {
				t.Fatalf("unexpected result: %v", err)
			}
		})
	}
}
