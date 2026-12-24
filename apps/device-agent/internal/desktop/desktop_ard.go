package desktop

import (
	"crypto/aes"
	"crypto/md5"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"math/big"
)

// RFB security type 30 uses DH and AES-128-ECB for its account proof.
// This runs against the local macOS server before publishing a desktop.
func authenticateMacDesktop(conn io.ReadWriter, username, password string) error {
	var header [4]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return err
	}
	size := int(binary.BigEndian.Uint16(header[2:]))
	if size < 64 || size > 1024 || len(username) >= 64 || len(password) >= 64 {
		return errors.New("invalid ARD negotiation")
	}
	parameters := make([]byte, 2*size)
	if _, err := io.ReadFull(conn, parameters); err != nil {
		return err
	}
	generator := new(big.Int).SetBytes(header[:2])
	prime := new(big.Int).SetBytes(parameters[:size])
	server := new(big.Int).SetBytes(parameters[size:])
	one := big.NewInt(1)
	upper := new(big.Int).Sub(prime, one)
	if prime.BitLen() < 8*(size-1) || prime.Bit(0) == 0 ||
		generator.Cmp(one) <= 0 || generator.Cmp(upper) >= 0 ||
		server.Cmp(one) <= 0 || server.Cmp(upper) >= 0 {
		return errors.New("invalid ARD exchange parameters")
	}
	private, err := rand.Int(rand.Reader, new(big.Int).Sub(upper, big.NewInt(2)))
	if err != nil {
		return err
	}
	private.Add(private, big.NewInt(2))
	public := new(big.Int).Exp(generator, private, prime)
	shared := new(big.Int).Exp(server, private, prime).FillBytes(make([]byte, size))
	digest := md5.Sum(shared)
	cipher, err := aes.NewCipher(digest[:])
	if err != nil {
		return err
	}
	packet := make([]byte, 128+size)
	rand.Read(packet[:128])
	copy(packet[:64], username)
	packet[len(username)] = 0
	copy(packet[64:128], password)
	packet[64+len(password)] = 0
	for start := 0; start < 128; start += aes.BlockSize {
		block := packet[start : start+aes.BlockSize]
		cipher.Encrypt(block, block)
	}
	public.FillBytes(packet[128:])
	if _, err := conn.Write(packet); err != nil {
		return err
	}
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return err
	}
	if binary.BigEndian.Uint32(header[:]) != 0 {
		return errors.New("macOS refused the ARD account")
	}
	return nil
}
